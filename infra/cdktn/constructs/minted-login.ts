import { Construct } from "constructs";
import { Item } from "../.gen/providers/onepassword/item";
import { Password } from "../.gen/providers/random/password";
import { Bytes } from "../.gen/providers/random/bytes";

export interface MintedLoginProps {
  /** 1Password vault UUID. */
  vault: string;
  /** Item title. Kept verbatim, including historical spellings, because the cluster reads it. */
  title: string;
  /** Name of the consumer that presents the credential. It reads as the login's username. */
  username: string;
  url?: string;
  /** HCL resource name of the random value. Kept to preserve the state address. */
  randomLogicalId: string;
  /** HCL resource name of the 1Password item. Kept to preserve the state address. */
  itemLogicalId: string;
  /** `password` is 48 alphanumeric characters. `hex` is 32 random bytes as 64 hex characters. */
  kind?: "password" | "hex";
}

/**
 * A credential nothing upstream issues, invented here and written to 1Password.
 *
 * The random value is created once and left alone by later applies, so a client that
 * already holds the key does not break. The value is in Terraform state (sensitive,
 * stored). That is the price of generating the credential here instead of pasting it.
 */
export class MintedLogin extends Construct {
  constructor(scope: Construct, id: string, props: MintedLoginProps) {
    super(scope, id);

    let value: string;
    if (props.kind === "hex") {
      const bytes = new Bytes(this, "random", { length: 32 });
      bytes.overrideLogicalId(props.randomLogicalId);
      value = bytes.hex;
    } else {
      const password = new Password(this, "random", {
        length: 48,
        special: false,
      });
      password.overrideLogicalId(props.randomLogicalId);
      value = password.result;
    }

    new Item(this, "item", {
      vault: props.vault,
      title: props.title,
      category: "login",
      url: props.url,
      username: props.username,
      password: value,
    }).overrideLogicalId(props.itemLogicalId);
  }
}
