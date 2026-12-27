/** Una red de mentira con `pocket` desplegado, un bolsillo abierto y un comercio registrado. */
import { freshAddr } from "./app.js";
import { deploymentV2, newContract, writeDeployments } from "./deployments.js";
import { type EnvelopeBody, newPocket } from "./envelopes.js";
import { pocketDeployment, writePocketDeployment } from "./pocket.js";
import { fakeNetwork } from "./relayer.js";

export function pocketNetwork() {
  const chain = fakeNetwork();
  const v2 = deploymentV2();
  const contract = newContract();
  /** Los archivos del despliegue, con el nombre de su variable de entorno. */
  const env = {
    DEPLOYMENTS_FILE: writeDeployments(v2.json),
    POCKET_DEPLOYMENT_FILE: writePocketDeployment(pocketDeployment(v2.json, contract)),
  };
  chain.pocket.pool = v2.json.contracts.pool.id;
  const pocket = newPocket(contract);
  chain.pocket.pockets.set(pocket.id, pocket.status);
  const merchant = freshAddr();
  const record = { territoryId: "ab".repeat(32), name: "", category: "cafe", latE3: 4598, lngE3: -74073, consent: "cd".repeat(32) };
  chain.merchants.set(merchant, record);
  /** Otra cuenta, sin pasar por el código del relayer, cobra ese sobre en el ledger actual. */
  const payElsewhere = ({ amount, ...envelope }: EnvelopeBody): boolean =>
    chain.pocket.redeem({ ...envelope, amount: BigInt(amount) }, chain.ledger, chain.merchants);
  return { chain, env, pocket, merchant, record, payElsewhere };
}
