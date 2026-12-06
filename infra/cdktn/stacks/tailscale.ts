import * as path from "path";
import { Construct } from "constructs";
import {
  CloudBackend,
  Fn,
  NamedCloudWorkspace,
  TerraformAsset,
  TerraformStack,
} from "cdktn";
import { TailscaleProvider } from "../.gen/providers/tailscale/provider";
import { Acl } from "../.gen/providers/tailscale/acl";
import { DnsPreferences } from "../.gen/providers/tailscale/dns-preferences";
import { DnsSplitNameservers } from "../.gen/providers/tailscale/dns-split-nameservers";
import { TailnetSettings } from "../.gen/providers/tailscale/tailnet-settings";

// The tailnet policy file, DNS and settings. Ported from infra/terraform/tailscale.
//
// Every resource sets overrideLogicalId to its HCL name. That keeps each address
// identical to the one in the existing HCP Terraform state, so a plan shows no
// changes instead of a destroy and create.
export class TailscaleStack extends TerraformStack {
  constructor(scope: Construct, id: string) {
    super(scope, id);

    // Same HCP Terraform workspace the HCL uses, so the state carries over.
    new CloudBackend(this, {
      hostname: "app.terraform.io",
      organization: "rwaltr",
      workspaces: new NamedCloudWorkspace("tailscale-provisioner"),
    });

    // Credentials come from TAILSCALE_OAUTH_CLIENT_ID and
    // TAILSCALE_OAUTH_CLIENT_SECRET, which the tf:* mise tasks export from fnox.
    // The tailnet is not set: omitting it uses the tailnet that owns the credential.
    new TailscaleProvider(this, "tailscale", {});

    // shortcut: policy.hujson is still read from infra/terraform/tailscale while
    // the HCL exists, so there is one copy. Move it next to this stack when the
    // HCL is deleted.
    const policy = new TerraformAsset(this, "policy", {
      path: path.resolve(__dirname, "../../terraform/tailscale/policy.hujson"),
    });

    // Owns the WHOLE policy file: the API replaces it wholesale. Do not set
    // overwriteExistingContent. The provider's refusal to change an unimported
    // policy is the guard. See docs/tailscale.md.
    new Acl(this, "tailnet", {
      acl: Fn.file(policy.path),
    }).overrideLogicalId("tailnet");

    // MagicDNS is VPN plumbing, not a convenience. It keeps a later swap of the
    // control plane from becoming a rewrite of everything that names a peer.
    new DnsPreferences(this, "dns_tailnet", {
      magicDns: true,
    }).overrideLogicalId("tailnet");

    // Split DNS: tailnet clients resolve internal hostnames through the cluster's
    // k8s-gateway (10.10.100.53). It works because the operator's Connector
    // advertises 10.10.100.0/24.
    new DnsSplitNameservers(this, "waltr_tech", {
      domain: "waltr.tech",
      nameservers: ["10.10.100.53"],
    }).overrideLogicalId("waltr_tech");

    new TailnetSettings(this, "settings_tailnet", {
      // Stops the console editing the policy file by hand, and links to where it lives.
      aclsExternallyManagedOn: true,
      aclsExternalLink:
        "https://github.com/rwaltr/home-ops/blob/main/infra/terraform/tailscale/policy.hujson",
      // Certificates for *.<tailnet>.ts.net. Tailscale publishes machine names on a
      // public Certificate Transparency ledger when this is on.
      httpsEnabled: true,
    }).overrideLogicalId("tailnet");
  }
}
