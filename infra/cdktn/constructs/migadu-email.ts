import { Construct } from "constructs";
import { DnsRecord } from "../.gen/providers/cloudflare/dns-record";

export interface MigaduEmailProps {
  /** Cloudflare zone that receives these records. */
  zoneId: string;
  /** Domain used to form the three Migadu DKIM targets. */
  domain: string;
  /** Per-domain Migadu verification token. */
  verificationToken: string;
  /** Existing HCL resource-name prefix, retained to preserve Terraform state addresses. */
  resourcePrefix: string;
  /** Historical HCL casing for MX, DKIM, SPF and DMARC resource names. */
  resourceIdCase: "lower" | "upper";
  /** rwwalter.com has an additional Migadu autoconfig alias. */
  autoconfig?: boolean;
}

/** The standard Migadu DNS records for one Cloudflare zone. */
export class MigaduEmail extends Construct {
  constructor(scope: Construct, id: string, props: MigaduEmailProps) {
    super(scope, id);

    const typeCase = (name: string) =>
      props.resourceIdCase === "upper" ? name.toUpperCase() : name.toLowerCase();
    const add = (
      constructId: string,
      legacyName: string,
      type: string,
      name: string,
      content: string,
      priority?: number,
    ) => {
      // Construct paths are new, but the state addresses must remain the HCL names.
      new DnsRecord(this, constructId, {
        zoneId: props.zoneId,
        type,
        name,
        content,
        priority,
        ttl: 1,
      }).overrideLogicalId(`${props.resourcePrefix}_${legacyName}`);
    };

    add(
      "verification",
      "MigaduVerify",
      "TXT",
      "@",
      `hosted-email-verify=${props.verificationToken}`,
    );

    for (const priority of [10, 20]) {
      const index = priority === 10 ? 1 : 2;
      add(
        `mx${index}`,
        `${typeCase("MX")}${index}`,
        "MX",
        "@",
        `aspmx${index}.migadu.com`,
        priority,
      );
    }

    for (const index of [1, 2, 3]) {
      add(
        `dkim${index}`,
        `${typeCase("DKIM")}${index}`,
        "CNAME",
        `key${index}._domainkey`,
        `key${index}.${props.domain}._domainkey.migadu.com`,
      );
    }

    add(
      "spf",
      typeCase("SPF"),
      "TXT",
      "@",
      "v=spf1 include:spf.migadu.com -all",
    );
    add(
      "dmarc",
      typeCase("DMARC"),
      "TXT",
      "_dmarc",
      "v=DMARC1; p=quarantine;",
    );

    if (props.autoconfig) {
      add(
        "autoconfig",
        "autoconfig",
        "CNAME",
        "autoconfig",
        "autoconfig.migadu.com",
      );
    }
  }
}
