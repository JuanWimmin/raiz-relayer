/**
 * StellarService: la única puerta entre las rutas HTTP y la red.
 *
 * Cada operación sigue el mismo patrón de tres pasos:
 *   1. preflight  — validación de argumentos y lecturas (FUERA de la cola):
 *                   un 400/404/409/422 se responde sin esperar ni firmar nada.
 *   2. hooks.afterPreflight — la ruta consume aquí sus cupos de rate-limit
 *                   (si lanza RATE_LIMITED, no se envía nada).
 *   3. enqueue(submitTransaction) — la cola serializa los envíos de la cuenta firmante.
 *
 * Con diario de tareas (`deps.journal`, siempre en el servidor) hay dos reglas
 * más. Nada se firma sin dejar constancia: `afterPreflight` devuelve el diario
 * de intentos de la tarea y `submitTransaction` escribe en él cada sobre antes
 * de enviarlo. Y a la cabeza de cada tarea, antes de pedir la secuencia, se
 * resuelve el sobre que haya quedado sin resultado (src/journal/resolve.ts): si
 * todavía puede aplicarse, la tarea no firma nada y responde un error
 * reintentable.
 *
 * Los ScVal se construyen en el preflight (pueden lanzar VALIDATION_ERROR);
 * el `build` que recibe la cola solo arma la TransactionBuilder con la cuenta
 * fresca. Fees como en la app: 500_000 stroops para Soroban, 1_000 clásico.
 *
 * Un error de contrato o de pago sale de aquí traducido con el esquema del
 * despliegue y el activo de la configuración (`withErrorContext`, ver
 * src/errors.ts): submit.ts traduce sin saberlos, y no se toca.
 */
import {
  Account,
  Asset,
  Contract,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  type Transaction,
  type xdr,
} from "@stellar/stellar-sdk";
import type { Config } from "../config.js";
import { type ErrorContext, RelayerError, assetMessages, errorContext, redeemErrorContext, withErrorContext } from "../errors.js";
import { createResolver } from "../journal/resolve.js";
import type { Journal } from "../journal/store.js";
import type { Logger } from "../logger.js";
import type { PocketReading } from "../pockets/status.js";
import { SerialQueue } from "../queue.js";
import type {
  DeregisterMerchantInput,
  FaucetInput,
  FaucetResult,
  HealthSnapshot,
  IssueCredentialInput,
  MintResidentInput,
  RedeemEnvelopeInput,
  RegisterMerchantInput,
  RegisterMerchantV2Input,
  RegisterTerritoryInput,
  ResidentCredential,
  ServiceHooks,
  StellarService,
  SubmitResult,
  VaultDepositInput,
  VaultRedeemInput,
} from "../types.js";
import { createClients, type Clients } from "./client.js";
import {
  addressToScVal,
  bytes32FromHex,
  bytes32ToScVal,
  i128ToScVal,
  i32ToScVal,
  merchantDataToScVal,
  redeemToScVals,
  stringToScVal,
  stroopsToDecimal,
  symbolToScVal,
} from "./encode.js";
import {
  VERIFIED_PROTOCOL,
  assertCanIssueCredential,
  assertCanMintResident,
  assertCanRedeem,
  assertCanRevokeCredential,
  chainHistory,
  contractExists,
  loadHorizonAccount,
  merchantExists,
  networkInfo,
  readCredential,
  readPocket,
  signerAssetBalanceStroops,
  territoryExists,
} from "./reads.js";
import { verifySignerAuthority } from "./signer.js";
import { submitTransaction, type SubmitDeps, type SubmitSpec } from "./submit.js";

export interface StellarServiceDeps {
  config: Config;
  /** Clave que firma (la de RELAYER_SIGNER_SECRET): la maestra de la cuenta firmante o un firmante suyo. */
  signerKeypair: Keypair;
  logger: Logger;
  clients?: Clients;
  queue?: SerialQueue;
  /**
   * Resultado de la verificación del firmante en el arranque: `true`, o `null`
   * si Horizon no respondió ("no verificado"). Con `unauthorized` el proceso no
   * llega a crear el servicio. Por defecto `null`.
   */
  signerAuthorized?: boolean | null;
  /**
   * Diario de tareas. Con él, el servicio no firma nada que no quede registrado
   * y resuelve el sobre pendiente antes de firmar otro. Sin él (tests de la
   * capa Stellar) se comporta como la 0.3.1.
   */
  journal?: Journal | undefined;
}

const SOROBAN_FEE = "500000";
const CLASSIC_FEE = "1000";

export function createStellarService(deps: StellarServiceDeps): StellarService {
  const { config, signerKeypair, logger } = deps;
  const clients = deps.clients ?? createClients(config);
  const queue = deps.queue ?? new SerialQueue({ cap: config.queueCap, jobTimeoutMs: config.jobTimeoutMs, logger });
  // La CUENTA firmante (el admin en v1, el operador en v2): origen de las
  // transacciones y la cuenta con la que el relayer actúa en los contratos (el
  // argumento `admin` de los métodos de v1). Quien firma es `signerKeypair`,
  // que puede ser otra clave.
  const signerAccount = config.signerAccount;
  const faucetAsset = new Asset(config.asset.code, config.asset.issuer);
  const assetName = `${config.asset.code}:${config.asset.issuer}`;
  const errorCtx = errorContext(config);
  const assetTexts = assetMessages(config.asset.code);

  const submitDeps: SubmitDeps = { rpc: clients.rpc, keypair: signerKeypair, config, logger };

  const journal = deps.journal;
  const resolver =
    journal === undefined
      ? undefined
      : createResolver({ journal, rpc: clients.rpc, history: chainHistory(clients.rpc, clients.horizon), config, logger });

  /* Resolver el sobre pendiente ocupa un turno de la cola, como cualquier
   * tarea: así nunca corre a la vez que un envío. Las llamadas que coinciden
   * comparten el mismo turno. */
  let settling: Promise<{ pending: boolean }> | undefined;
  const settlePending = (): Promise<{ pending: boolean }> => {
    if (resolver === undefined || journal?.pendingAttempt() === undefined) return Promise.resolve({ pending: false });
    settling ??= queue
      .enqueue(() => resolver.settle(), "settle_pending")
      .finally(() => {
        settling = undefined;
      });
    return settling;
  };
  /** Lo mismo sin esperar el resultado: para cuando al cliente ya se le respondió. */
  const settleInBackground = (): void => {
    settlePending().catch((e: unknown) => {
      logger.warn({ err: e }, "no se pudo resolver ahora el sobre pendiente; se reintenta más tarde");
    });
  };

  // ¿El firmante puede firmar por la cuenta firmante? Último resultado
  // VERIFICADO: parte del que deja el arranque y lo refresca cada lectura de
  // salud. null = todavía no se pudo comprobar.
  let signerAuthorized: boolean | null = deps.signerAuthorized ?? null;
  // Último protocolo de red por el que ya se avisó (ver VERIFIED_PROTOCOL).
  let warnedProtocol: number | undefined;

  const sorobanBuild =
    (contractId: string, method: string, args: xdr.ScVal[]) =>
    (account: Account): Transaction =>
      new TransactionBuilder(account, { fee: SOROBAN_FEE, networkPassphrase: config.networkPassphrase })
        .addOperation(new Contract(contractId).call(method, ...args))
        .setTimeout(config.txTimeoutSeconds)
        .build();

  const sorobanSpec = (contractId: string, method: string, args: xdr.ScVal[]): SubmitSpec => ({
    kind: "soroban",
    contractId,
    label: method,
    build: sorobanBuild(contractId, method, args),
  });

  const run = (
    spec: SubmitSpec,
    hooks: ServiceHooks | undefined,
    { resultExtras, errors = errorCtx }: { resultExtras?: Record<string, string>; errors?: ErrorContext } = {},
  ): Promise<SubmitResult> => {
    const label = spec.label ?? spec.kind;
    // Capacidad ANTES del hook: afterPreflight consume el cupo de rate-limit,
    // y un QUEUE_FULL (503) no debe quemar el turno de 10 min del cliente.
    // assertCapacity y enqueue van en el mismo tick síncrono, así que si el
    // primero pasa, el segundo no puede rechazar por cupo.
    queue.assertCapacity(label);
    const returned = hooks?.afterPreflight?.(resultExtras === undefined ? undefined : { resultExtras });
    const attempts = typeof returned === "object" ? returned : undefined;
    if (resolver !== undefined && attempts === undefined) {
      throw new RelayerError("INTERNAL", "La operación no quedó registrada en el diario de tareas: no se firma.");
    }
    return queue.enqueue(async () => {
      if (resolver !== undefined) {
        try {
          await resolver.clearBeforeSigning();
        } catch (e) {
          settleInBackground();
          throw e;
        }
      }
      try {
        return await submitTransaction(attempts === undefined ? submitDeps : { ...submitDeps, journal: attempts }, spec);
      } catch (e) {
        // Si el sobre quedó sin resultado, se sigue preguntando por él sin
        // esperar a que llegue otra petición.
        if (journal?.pendingAttempt() !== undefined) settleInBackground();
        // submit.ts traduce los errores de contrato y de pago sin saber el
        // esquema ni el activo: aquí se traducen con ellos, antes de que el
        // error llegue a la respuesta y al diario de tareas. Va aquí, y no en
        // un `.catch` de la cola, para no añadir un salto de promesa: el orden
        // entre esta respuesta y la resolución del sobre en segundo plano no
        // cambia.
        throw withErrorContext(e, errors);
      }
    }, label);
  };

  const pocketContract = (): string => {
    if (config.pocket === undefined) throw new RelayerError("INTERNAL", "Este relayer no tiene ningún contrato `pocket` configurado.");
    return config.pocket.contract;
  };

  const assertAddress = (address: string): { isContract: boolean } => {
    if (StrKey.isValidContract(address)) return { isContract: true };
    if (StrKey.isValidEd25519PublicKey(address)) return { isContract: false };
    throw new RelayerError("VALIDATION_ERROR", "address debe ser una cuenta G… o un contrato C… válido.", {
      field: "address",
    });
  };

  return {
    async registerMerchant(input: RegisterMerchantInput, hooks?: ServiceHooks): Promise<SubmitResult> {
      assertAddress(input.address);
      // `verified` lo fija el servidor (como hoy la app): no lo decide el cliente.
      const data = merchantDataToScVal({ ...input, verified: true });
      if (await merchantExists(clients.rpc, config, input.address, logger)) {
        throw new RelayerError("MERCHANT_EXISTS", "Este comercio ya está registrado; re-registrarlo requiere intervención del admin.", {
          address: input.address,
        });
      }
      return run(sorobanSpec(config.contracts.pool, "register_merchant", [data]), hooks);
    },

    // ─── Comercios con el esquema 2 (R3) ─────────────────────────────────────

    async registerMerchantV2(input: RegisterMerchantV2Input, hooks?: ServiceHooks): Promise<SubmitResult> {
      // `register_merchant(merchant, territory_id, name, category, lat_e3,
      // lng_e3, consent)` de v2: la autoriza `require_operator`, que mira la
      // cuenta del operador, el origen de la transacción.
      const args = [
        addressToScVal(input.address),
        bytes32ToScVal(bytes32FromHex(input.territoryId)),
        stringToScVal(input.name),
        symbolToScVal(input.category),
        i32ToScVal(input.latE3),
        i32ToScVal(input.lngE3),
        bytes32ToScVal(bytes32FromHex(input.consent)),
      ];
      // Lecturas previas, fuera de la cola y en el orden del contrato: primero
      // el territorio, después el comercio. Se responden aquí, sin registrar la
      // tarea, sin gastar cupo y sin firmar nada.
      if (!(await territoryExists(clients.rpc, config, input.territoryId, logger))) {
        throw new RelayerError("TERRITORY_NOT_FOUND", "El territorio no existe en el Pool.", { territoryId: input.territoryId });
      }
      if (await merchantExists(clients.rpc, config, input.address, logger)) {
        throw new RelayerError(
          "MERCHANT_EXISTS",
          "El comercio ya está registrado en el Pool. Para cambiar sus datos hay que darlo de baja y registrarlo de nuevo.",
          { address: input.address },
        );
      }
      return run(sorobanSpec(config.contracts.pool, "register_merchant", args), hooks);
    },

    async deregisterMerchant(input: DeregisterMerchantInput, hooks?: ServiceHooks): Promise<SubmitResult> {
      // `deregister_merchant(caller, merchant)` de v2: la pide la cuenta firmante,
      // que es la del operador (`require_operator_or`), y la autoriza el origen
      // de la transacción. La baja que pide el propio comercio la firma su
      // billetera en la app: no pasa por aquí.
      const args = [addressToScVal(signerAccount), addressToScVal(input.merchant)];
      // Lectura previa, fuera de la cola: un comercio que no está se responde
      // aquí, sin registrar la tarea ni firmar nada.
      if (!(await merchantExists(clients.rpc, config, input.merchant, logger))) {
        throw new RelayerError("MERCHANT_NOT_FOUND", "El comercio no está registrado en el Pool.", { merchant: input.merchant });
      }
      return run(sorobanSpec(config.contracts.pool, "deregister_merchant", args), hooks);
    },

    async registerTerritory(input: RegisterTerritoryInput, hooks?: ServiceHooks): Promise<SubmitResult> {
      // `register_territory(id, name)` de v2: la autoriza `require_operator`,
      // que mira la cuenta del operador, el origen de la transacción.
      const id = bytes32ToScVal(bytes32FromHex(input.territoryId));
      const name = stringToScVal(input.name);
      // Lectura previa, fuera de la cola: un territorio que ya existe se
      // responde aquí, sin registrar la tarea ni firmar nada.
      if (await territoryExists(clients.rpc, config, input.territoryId, logger)) {
        throw new RelayerError("TERRITORY_EXISTS", "El territorio ya está registrado en el Pool.", { territoryId: input.territoryId });
      }
      return run(sorobanSpec(config.contracts.pool, "register_territory", [id, name]), hooks);
    },

    async mintResident(input: MintResidentInput, hooks?: ServiceHooks): Promise<SubmitResult> {
      const resident = addressToScVal(input.address);
      const barrio = bytes32ToScVal(bytes32FromHex(input.barrioId));
      const args = [addressToScVal(signerAccount), resident, barrio];
      // Lectura previa, fuera de la cola: si la dirección ya es residente (o el
      // territorio no tiene admin) se responde aquí, antes de `afterPreflight`.
      // El canje no llega a reservar su código ni a consumir cupo.
      await assertCanMintResident(clients.rpc, config, args, logger);
      return run(sorobanSpec(config.contracts.governance, "mint_resident", args), hooks);
    },

    async issueCredential(input: IssueCredentialInput, hooks?: ServiceHooks): Promise<SubmitResult> {
      // `issue_credential(issuer, resident, territory_id)` de v2: `issuer` es la
      // cuenta del operador, la que firma. Governance exige que sea la autoridad
      // emisora del territorio (src/stellar/reads.ts).
      const args = [addressToScVal(signerAccount), addressToScVal(input.address), bytes32ToScVal(bytes32FromHex(input.territoryId))];
      // Lecturas previas, fuera de la cola y antes de `afterPreflight`: un canje
      // que no puede salir no reserva su código ni consume cupo. Primero el Pool:
      // Governance no lo conoce, y emitiría para un territorio que no existe.
      if (!(await territoryExists(clients.rpc, config, input.territoryId, logger))) {
        throw new RelayerError("TERRITORY_NOT_FOUND", "El territorio no existe en el Pool.", { territoryId: input.territoryId });
      }
      await assertCanIssueCredential(clients.rpc, config, args, input.territoryId, logger);
      return run(sorobanSpec(config.contracts.governance, "issue_credential", args), hooks);
    },

    credentialOf(resident: string): Promise<ResidentCredential | undefined> {
      return readCredential(clients.rpc, config, resident, logger);
    },

    async revokeCredential(credential: ResidentCredential, hooks?: ServiceHooks): Promise<SubmitResult> {
      // `revoke_credential(issuer, resident)` de v2, con la misma autoridad que la emisión.
      const args = [addressToScVal(signerAccount), addressToScVal(credential.resident)];
      await assertCanRevokeCredential(clients.rpc, config, args, credential.territoryId, logger);
      return run(sorobanSpec(config.contracts.governance, "revoke_credential", args), hooks);
    },

    async faucet(input: FaucetInput, hooks?: ServiceHooks): Promise<FaucetResult> {
      const { address } = input;
      const { isContract } = assertAddress(address);
      const amount = config.faucetAmountStroops;

      if (isContract) {
        // C…: cualquier strkey válida "parece" una smart account, pero el SAC
        // transfiere a direcciones sin desplegar igual (saldo irrecuperable) y
        // eso evadiría la ventana por address con C… aleatorios. Preflight de
        // existencia antes de nada.
        if (!(await contractExists(clients.rpc, address, logger))) {
          throw new RelayerError("ACCOUNT_NOT_FOUND", "El contrato destino no existe en la red (despliega la smart account primero).", {
            address,
          });
        }
      } else {
        // G…: Horizon nos dice de antemano lo que la op `payment` fallaría on-chain.
        const info = await loadHorizonAccount(clients.horizon, address, config.asset, logger);
        if (!info.exists) {
          throw new RelayerError("ACCOUNT_NOT_FOUND", "La cuenta destino no existe en la red (fondéala primero con friendbot).", {
            address,
          });
        }
        if (!info.trustline) {
          throw new RelayerError("NO_TRUSTLINE", assetTexts.noTrustline, { address, asset: assetName });
        }
        if (!info.trustline.authorized) {
          throw new RelayerError("TRUSTLINE_DEAUTHORIZED", assetTexts.deauthorized, { address });
        }
      }

      const balance = await signerAssetBalanceStroops(clients.horizon, config, logger);
      if (balance < amount) {
        logger.error({ signerAssetStroops: balance.toString(), needed: amount.toString() }, "faucet: sin fondos");
        throw new RelayerError("FAUCET_EMPTY", assetTexts.faucetEmpty, {
          signerAssetStroops: balance.toString(),
          amountStroops: amount.toString(),
        });
      }

      let spec: SubmitSpec;
      let method: FaucetResult["method"];
      if (isContract) {
        // C… (smart account): no tiene trustline clásica, se transfiere vía SAC.
        method = "sac_transfer";
        spec = sorobanSpec(config.contracts.usdc_sac, "transfer", [
          addressToScVal(signerAccount),
          addressToScVal(address),
          i128ToScVal(amount),
        ]);
      } else {
        // G…: op `payment` clásica, así aparece en el historial de Horizon de la app.
        method = "payment";
        const amountDecimal = stroopsToDecimal(amount);
        spec = {
          kind: "classic",
          label: "faucet_payment",
          build: (account: Account) =>
            new TransactionBuilder(account, { fee: CLASSIC_FEE, networkPassphrase: config.networkPassphrase })
              .addOperation(Operation.payment({ destination: address, asset: faucetAsset, amount: amountDecimal }))
              .setTimeout(config.txTimeoutSeconds)
              .build(),
        };
      }

      // Lo que la respuesta añade al hash y al ledger se sabe ya: va con la tarea.
      const extras = { amountStroops: amount.toString(), asset: assetName, method };
      const result = await run(spec, hooks, { resultExtras: extras });
      return { ...result, ...extras };
    },

    async vaultDeposit(input: VaultDepositInput, hooks?: ServiceHooks): Promise<SubmitResult> {
      const barrio = bytes32ToScVal(bytes32FromHex(input.barrioId));
      const amount = i128ToScVal(input.amountStroops);
      return run(sorobanSpec(config.contracts.pool, "deposit_idle_to_vault", [addressToScVal(signerAccount), barrio, amount]), hooks);
    },

    async vaultRedeem(input: VaultRedeemInput, hooks?: ServiceHooks): Promise<SubmitResult> {
      const barrio = bytes32ToScVal(bytes32FromHex(input.barrioId));
      const shares = i128ToScVal(input.shares);
      return run(sorobanSpec(config.contracts.pool, "redeem_from_vault", [addressToScVal(signerAccount), barrio, shares]), hooks);
    },

    async pocketStatus(pocketId: string): Promise<PocketReading> {
      return readPocket(clients.rpc, config, pocketContract(), pocketId, logger);
    },

    async redeemEnvelope(input: RedeemEnvelopeInput, hooks?: ServiceHooks): Promise<SubmitResult> {
      // `redeem` no autoriza a nadie: vale la firma del sobre, y la cuenta
      // firmante solo paga la comisión.
      const contract = pocketContract();
      const args = redeemToScVals(input);
      await assertCanRedeem(clients.rpc, config, contract, args, logger);
      return run(sorobanSpec(contract, "redeem", args), hooks, { errors: redeemErrorContext(config) });
    },

    async health(): Promise<HealthSnapshot> {
      const [net, signerAsset, authority] = await Promise.all([
        networkInfo(clients.rpc, config.networkPassphrase, logger),
        signerAssetBalanceStroops(clients.horizon, config, logger),
        // Un solo intento y nunca lanza: es una lectura aparte de la cuenta
        // firmante para que un fallo suyo no tumbe el health (solo deja el
        // estado como estaba).
        verifySignerAuthority(clients.horizon, config, { attempts: 1, logger }),
      ]);
      // Los firmantes de la cuenta pueden cambiar con el relayer en marcha
      // (rotación de clave): el estado sigue al ledger. `unknown` no lo toca.
      if (authority.status === "authorized") {
        if (signerAuthorized !== true) {
          logger.info(
            { signerAccount, signer: config.signerPublicKey, weight: authority.weight, required: authority.required },
            "firmante verificado: puede firmar por la cuenta firmante",
          );
        }
        signerAuthorized = true;
      } else if (authority.status === "unauthorized") {
        if (signerAuthorized !== false) {
          logger.error({ signerAccount, signer: config.signerPublicKey, reason: authority.reason }, authority.message);
        }
        signerAuthorized = false;
      }
      // La red va por delante de lo verificado: no se bloquea nada, pero se
      // avisa UNA vez por protocolo (el health se lee cada pocos segundos).
      if (net.protocolVersion > VERIFIED_PROTOCOL && warnedProtocol !== net.protocolVersion) {
        warnedProtocol = net.protocolVersion;
        logger.warn(
          { protocolVersion: net.protocolVersion, verifiedProtocol: VERIFIED_PROTOCOL, version: config.version },
          "la red usa un protocolo más nuevo que el verificado por esta versión: corre la sonda (npm run sonda) y actualiza @stellar/stellar-sdk si falla",
        );
      }
      return {
        protocolVersion: net.protocolVersion,
        latestLedger: net.latestLedger,
        signerAssetStroops: signerAsset.toString(),
        signerAuthorized,
      };
    },

    queuePending(): number {
      return queue.pending();
    },

    settlePending,
  };
}
