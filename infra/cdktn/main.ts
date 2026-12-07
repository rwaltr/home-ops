import { App } from "cdktn";
import { BootstrapStack } from "./stacks/bootstrap";
import { CloudflareStack } from "./stacks/cloudflare";
import { TailscaleStack } from "./stacks/tailscale";
import { TfCloudStack } from "./stacks/tf-cloud";

// One app, one stack per HCP Terraform workspace. Each stack name matches the
// directory it replaces in infra/terraform. Stacks are added one at a time, each
// gated on a clean `cdktn diff`. See docs/cdktn-migration.md.
const app = new App();
new BootstrapStack(app, "bootstrap");
new CloudflareStack(app, "cloudflare");
new TailscaleStack(app, "tailscale");
new TfCloudStack(app, "tf-cloud");
app.synth();
