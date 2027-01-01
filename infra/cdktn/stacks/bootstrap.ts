import { Construct } from "constructs";
import {
  CloudBackend,
  Fn,
  NamedCloudWorkspace,
  TerraformIterator,
  TerraformStack,
  TerraformVariable,
  Token,
} from "cdktn";
import { TailscaleProvider } from "../.gen/providers/tailscale/provider";
import { OauthClient } from "../.gen/providers/tailscale/oauth-client";
import { OnepasswordProvider } from "../.gen/providers/onepassword/provider";
import { DataOnepasswordVault } from "../.gen/providers/onepassword/data-onepassword-vault";
import { Item } from "../.gen/providers/onepassword/item";
import { CloudflareProvider } from "../.gen/providers/cloudflare/provider";
import { DataCloudflareAccounts } from "../.gen/providers/cloudflare/data-cloudflare-accounts";
import { DataCloudflareZones } from "../.gen/providers/cloudflare/data-cloudflare-zones";
import { AccountToken } from "../.gen/providers/cloudflare/account-token";
import { RandomProvider } from "../.gen/providers/random/provider";
import { MintedLogin } from "../constructs/minted-login";

// The "cloud bootstrap" project: the single place where a cloud credential becomes a
// 1Password item. Ported from infra/terraform/bootstrap.
//
// Everything else in this repo reads secrets. Nothing else writes them. That keeps
// this the one project that needs OP_SERVICE_ACCOUNT_TOKEN.
//
// The one credential Terraform cannot make for itself is the trust credential it logs
// in with. That is made by hand once in the Tailscale admin console and pasted into the
// `tailscale-bootstrap` 1Password item. Everything produced from here on is code.
//
// Every resource sets overrideLogicalId to its HCL name so each address matches the
// existing HCP Terraform state. A drift here would recreate a credential in use.
export class BootstrapStack extends TerraformStack {
  constructor(scope: Construct, id: string) {
    super(scope, id);

    new CloudBackend(this, {
      hostname: "app.terraform.io",
      organization: "rwaltr",
      workspaces: new NamedCloudWorkspace("bootstrap-provisioner"),
    });

    // Credentials come from the tf:* mise tasks:
    //   TAILSCALE_OAUTH_CLIENT_ID / _SECRET  the hand-made trust credential
    //   OP_SERVICE_ACCOUNT_TOKEN             from the OS keychain
    //   CLOUDFLARE_API_TOKEN                 the account token that can mint tokens
    new TailscaleProvider(this, "tailscale", {});
    new OnepasswordProvider(this, "onepassword", {});
    new CloudflareProvider(this, "cloudflare", {});
    // No configuration. random only needs to be declared for the stack to validate.
    new RandomProvider(this, "random", {});

    const vaultName = new TerraformVariable(this, "onepassword_vault", {
      description:
        "1Password vault holding this cluster's secrets. Same vault fnox's `op` provider reads.",
      type: "string",
      default: "home-ops",
    });
    const vault = new DataOnepasswordVault(this, "data_secrets", {
      name: vaultName.stringValue,
    });
    vault.overrideLogicalId("secrets");

    // --- Tailscale operator ---------------------------------------------------
    //
    // Scopes mirror the Tailscale operator install docs. The bootstrap credential has
    // to hold the same two scopes: Tailscale refuses to let a credential grant what it
    // does not have. Services is absent on purpose. Add it here and to the credential
    // together if Tailscale Services is ever wanted.
    //
    // tags is not optional: tag:k8s-operator must own tag:k8s in the policy file
    // (infra/cdktn/policy.hujson) or device creation fails later.
    const operator = new OauthClient(this, "operator", {
      // Capped at 50 characters, and Tailscale rejects punctuation here.
      description: "mouse k8s operator - home-ops repo",
      scopes: ["devices:core", "auth_keys"],
      tags: ["tag:k8s-operator"],
    });
    operator.overrideLogicalId("operator");

    // The 1Password provider only writes custom fields inside a section. External
    // Secrets resolves two-level `item/field` references, so the pair goes in a
    // login's top-level fields: client ID as the username, secret as the password.
    //
    // The client secret is also in Terraform state. That is the price of generating the
    // credential here instead of pasting it.
    new Item(this, "item_tailscale_operator", {
      vault: vault.uuid,
      title: "tailscale-operator",
      category: "login",
      url: "https://login.tailscale.com/admin/settings/oauth",
      username: operator.id,
      password: operator.key,
    }).overrideLogicalId("tailscale_operator");

    // --- Cloudflare DNS tokens ------------------------------------------------
    //
    // Minted here instead of pasted from the dashboard. The credential they replace is
    // a user-scoped, never-expiring token shared by external-dns and cert-manager. No
    // automation can see it, and revoking it would break both at once.
    //
    // Nothing switches over by applying this. The ExternalSecrets still read the old
    // token until the flip described in docs/secrets.md.
    const accounts = new DataCloudflareAccounts(this, "data_this", {
      name: "WaltrTech",
    });
    accounts.overrideLogicalId("this");
    const accountId = accounts.result.get(0).id;

    // Zones are looked up, not managed. The cloudflare stack owns the zones themselves,
    // and managing them from two states would fight.
    const zoneId = (logicalId: string, name: string) => {
      const zones = new DataCloudflareZones(this, `data_${logicalId}`, { name });
      zones.overrideLogicalId(logicalId);
      // Filter to the exact name instead of trusting the lookup's match semantics. A
      // name filter that matched something else would mint a token for the wrong zone.
      //
      // forExpressionForList builds the `for` expression. A raw `${...}` string here is
      // escaped to `$${...}` once it sits inside the jsonencode key below.
      const ids = TerraformIterator.fromList(
        Token.asList(zones.result),
      ).forExpressionForList(`val.id if val.name == "${name}"`);
      return Token.asString(Fn.one(ids));
    };
    const waltrTech = zoneId("waltr_tech", "waltr.tech");
    const rwaltPro = zoneId("rwalt_pro", "rwalt.pro");

    // Zone-level "DNS Write". The zone scope comes from the resources block, so the
    // same group means "edit DNS in these zones only". Not the account-level DNS group,
    // which would allow editing zone configuration as well.
    const dnsWriteGroup = "4755a26eedb94da69e1066d98aa820be";

    // A finite expiry on purpose. The token it replaces never expires, so nothing would
    // prompt a rotation. Extending the date is a one-line apply.
    const dnsTokenExpiry = "2027-11-09T00:00:00Z";

    const zoneResources = (...ids: string[]) =>
      Fn.jsonencode(
        Object.fromEntries(
          ids.map((id) => [`com.cloudflare.api.account.zone.${id}`, "*"]),
        ),
      );

    // create_before_destroy mints the replacement first, so a 1Password item only ever
    // moves to a working value. Replacing the token while cert-manager is mid-renewal
    // would leave the ClusterIssuer unable to answer DNS-01.
    const externalDns = new AccountToken(this, "external_dns", {
      accountId,
      name: "home-ops-external-dns",
      policies: [
        {
          effect: "allow",
          permissionGroups: [{ id: dnsWriteGroup }],
          resources: zoneResources(waltrTech),
        },
      ],
      expiresOn: dnsTokenExpiry,
      lifecycle: { createBeforeDestroy: true },
    });
    externalDns.overrideLogicalId("external_dns");

    const certManager = new AccountToken(this, "cert_manager", {
      accountId,
      name: "home-ops-cert-manager",
      policies: [
        {
          effect: "allow",
          permissionGroups: [{ id: dnsWriteGroup }],
          resources: zoneResources(waltrTech, rwaltPro),
        },
      ],
      expiresOn: dnsTokenExpiry,
      lifecycle: { createBeforeDestroy: true },
    });
    certManager.overrideLogicalId("cert_manager");

    // Each token gets its own item, so revoking one cannot break the other. Not the
    // existing `cloudflare` item: adopting it would put unreviewed fields under
    // Terraform's control.
    new Item(this, "item_cloudflare_external_dns", {
      vault: vault.uuid,
      title: "cloudflare-external-dns",
      category: "login",
      url: "https://dash.cloudflare.com/profile/api-tokens",
      username: externalDns.id, // token id, for revoking in the dashboard
      password: externalDns.value,
    }).overrideLogicalId("cloudflare_external_dns");

    new Item(this, "item_cloudflare_cert_manager", {
      vault: vault.uuid,
      title: "cloudflare-cert-manager",
      category: "login",
      url: "https://dash.cloudflare.com/profile/api-tokens",
      username: certManager.id,
      password: certManager.value,
    }).overrideLogicalId("cloudflare_cert_manager");

    // --- Minted credentials ---------------------------------------------------
    //
    // Values nothing upstream issues and no human needs to read. Each client holds its
    // own, so revoking one does not disturb the others. `random_password` produces on
    // create only, so a later apply leaves an existing key alone.
    //
    // The title is what the cluster's ExternalSecret reads. It is kept verbatim,
    // including the `microtik-mcp` spelling.
    const minted = (
      id: string,
      props: {
        title: string;
        url?: string;
        randomLogicalId: string;
        kind?: "password" | "hex";
      },
    ) =>
      new MintedLogin(this, id, {
        vault: vault.uuid,
        username: "agentgateway",
        itemLogicalId: id,
        ...props,
      });

    // The front-door key consumers present to CLIProxyAPI. Not the provider credential:
    // those are browser OAuth logins the proxy refreshes and rewrites on its PVC.
    minted("cliproxyapi", {
      title: "cliproxyapi",
      url: "http://cliproxyapi.default.svc.cluster.local:8317",
      randomLogicalId: "cliproxyapi_key",
    });
    // Without a token, kubesearch-mcp's HTTP transport binds 0.0.0.0 with CORS `*` and
    // no auth.
    minted("kubesearch_mcp", {
      title: "kubesearch-mcp",
      url: "http://kubesearch-mcp.default.svc.cluster.local:3000/mcp",
      randomLogicalId: "kubesearch_mcp_token",
    });
    // MikroMCP's HTTP transport will not start without an identity. Its own item, not a
    // field on the hand-made `microtik` item, which holds the router password.
    minted("mikrotik_mcp", {
      title: "microtik-mcp",
      url: "http://10.10.0.1",
      randomLogicalId: "mikrotik_mcp_token",
    });

    // BookOrbit's initial local-admin setup requires a bootstrap token in production.
    // The operator reads it once through the setup UI; the app's one-time setup guard
    // rejects further use after the first account exists.
    new MintedLogin(this, "bookorbit_setup", {
      vault: vault.uuid,
      title: "bookorbit-setup",
      url: "https://bookorbit.waltr.tech",
      username: "bookorbit",
      itemLogicalId: "bookorbit_setup",
      randomLogicalId: "bookorbit_setup_token",
      kind: "hex",
    });

    // Inbound keys for the gateway's public door, one per client.
    const llm = "https://llm.waltr.tech";
    minted("grok", { title: "grok", url: llm, randomLogicalId: "grok_key" });
    minted("pebble_index", {
      title: "pebble-index",
      url: llm,
      randomLogicalId: "pebble_index_key",
    });
    // pi, the operator's own agent. It alone may reach the subscription models.
    minted("pi", { title: "pi", url: llm, randomLogicalId: "pi_key" });
    // Not a client credential: the key that encrypts MCP session IDs. 32 bytes as 64 hex
    // characters, which is what the gateway expects.
    minted("agentgateway_session", {
      title: "agentgateway-session",
      randomLogicalId: "session_key",
      kind: "hex",
    });
  }
}
