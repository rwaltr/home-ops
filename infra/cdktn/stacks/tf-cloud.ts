import { Construct } from "constructs";
import {
  CloudBackend,
  NamedCloudWorkspace,
  TerraformStack,
} from "cdktn";
import { TfeProvider } from "../.gen/providers/tfe/provider";
import { DataTfeOrganization } from "../.gen/providers/tfe/data-tfe-organization";
import { Workspace } from "../.gen/providers/tfe/workspace";
import { WorkspaceSettings } from "../.gen/providers/tfe/workspace-settings";

// The HCP Terraform workspaces the other stacks use. Ported from
// infra/terraform/tf-cloud.
//
// Execution mode and agent pool live on tfe_workspace_settings rather than on
// tfe_workspace, where both are deprecated. Local for all three: credentials come
// from fnox and never reach HCP Terraform, while the state still lives there.
//
// Unsetting execution_mode leaves any prior value unmanaged instead of reverting it to
// the old default of remote, so this cannot silently flip a workspace to remote
// execution. That would break it, because the credentials it needs are only ever
// exported locally.
const managed = {
  cloudflare: "cloudflare-provisioner",
  // The tailnet, and the project that turns cloud credentials into 1Password items.
  tailscale: "tailscale-provisioner",
  bootstrap: "bootstrap-provisioner",
};

export class TfCloudStack extends TerraformStack {
  constructor(scope: Construct, id: string) {
    super(scope, id);

    // This stack's own workspace. It manages the others, so it is the one stack that
    // must not be converted first.
    new CloudBackend(this, {
      hostname: "app.terraform.io",
      organization: "rwaltr",
      workspaces: new NamedCloudWorkspace("tfcloud-provision"),
    });

    // Authenticates through ~/.terraform.d/credentials.tfrc.json. No env vars needed.
    new TfeProvider(this, "tfe", {});

    const org = new DataTfeOrganization(this, "data_rwaltr", {
      name: "rwaltr",
    });
    org.overrideLogicalId("rwaltr");

    for (const [key, name] of Object.entries(managed)) {
      const workspace = new Workspace(this, `workspace_${key}`, {
        name,
        organization: org.name,
      });
      workspace.overrideLogicalId(key);

      new WorkspaceSettings(this, `settings_${key}`, {
        workspaceId: workspace.id,
        executionMode: "local",
      }).overrideLogicalId(key);
    }
  }
}
