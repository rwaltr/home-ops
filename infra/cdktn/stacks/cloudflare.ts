import { Construct } from "constructs";
import {
  CloudBackend,
  NamedCloudWorkspace,
  TerraformIterator,
  TerraformStack,
  Token,
} from "cdktn";
import { CloudflareProvider } from "../.gen/providers/cloudflare/provider";
import { Account } from "../.gen/providers/cloudflare/account";
import { Zone } from "../.gen/providers/cloudflare/zone";
import { DnsRecord } from "../.gen/providers/cloudflare/dns-record";
import { ZoneSetting } from "../.gen/providers/cloudflare/zone-setting";
import { DataCloudflareZone } from "../.gen/providers/cloudflare/data-cloudflare-zone";
import { DataCloudflareZones } from "../.gen/providers/cloudflare/data-cloudflare-zones";
import { PorkbunProvider } from "../.gen/providers/porkbun/provider";
import { DomainNameservers } from "../.gen/providers/porkbun/domain-nameservers";
import { MigaduEmail } from "../constructs/migadu-email";

// Cloudflare zones, DNS records and zone settings, plus Porkbun nameserver
// delegation. Ported from infra/terraform/cloudflare.
//
// Every resource sets overrideLogicalId to its HCL name so each address matches the
// existing HCP Terraform state. The `moved` blocks from the v4 to v5 provider
// migration are not carried over: the state already holds cloudflare_dns_record.*.

// Zone names. The same names appear unencrypted across the repo.
const domains = {
  personal: "waltr.tech",
  personallegacy: "blackphidora.com",
  familylegacy: "rwwalter.com",
  prof: "rwalt.pro",
};

// v5 models every zone setting as its own resource, so they live in one map and each
// zone iterates it.
//
// `minify` is gone (Cloudflare removed Auto Minify on 2024-08-05), `universal_ssl` is
// gone (the toggle is no longer exposed), and the Zero RTT setting id is `0rtt`.
const zoneSettings: { [key: string]: any } = {
  "0rtt": "on",
  always_online: "off",
  always_use_https: "on",
  automatic_https_rewrites: "on",
  brotli: "on",
  browser_check: "on",
  challenge_ttl: 1800,
  development_mode: "off",
  email_obfuscation: "on",
  hotlink_protection: "off",
  http3: "on",
  ip_geolocation: "on",
  ipv6: "on",
  min_tls_version: "1.2",
  opportunistic_encryption: "on",
  opportunistic_onion: "on",
  privacy_pass: "on",
  pseudo_ipv4: "off",
  rocket_loader: "off",
  // The API rejects a security_header payload without an integer max_age, even when
  // HSTS is disabled, so every field is spelled out to match the live value.
  security_header: {
    strict_transport_security: {
      enabled: false,
      max_age: 0,
      include_subdomains: false,
      preload: false,
      nosniff: false,
    },
  },
  security_level: "medium",
  server_side_exclude: "on",
  ssl: "strict",
  tls_1_3: "zrt",
  websockets: "on",
};

interface Rec {
  type: string;
  name: string;
  content: string;
  priority?: number;
  ttl?: number;
}

export class CloudflareStack extends TerraformStack {
  constructor(scope: Construct, id: string) {
    super(scope, id);

    // Same HCP Terraform workspace the HCL uses, so the state carries over.
    new CloudBackend(this, {
      hostname: "app.terraform.io",
      organization: "rwaltr",
      workspaces: new NamedCloudWorkspace("cloudflare-provisioner"),
    });

    // Credentials come from CLOUDFLARE_API_TOKEN, PORKBUN_API_KEY and
    // PORKBUN_SECRET_KEY, which the tf:* mise tasks export from fnox.
    new CloudflareProvider(this, "cloudflare", {});
    // Registry-side nameserver delegation only. Zones stay on Cloudflare.
    new PorkbunProvider(this, "porkbun", {});

    const account = new Account(this, "waltrtech", {
      name: "WaltrTech",
      settings: { enforceTwofactor: false },
    });
    account.overrideLogicalId("waltrtech");

    // Records are written with their HCL name as both construct id and logical id.
    const records = (zoneId: string, recs: { [id: string]: Rec }) => {
      for (const [rid, r] of Object.entries(recs)) {
        new DnsRecord(this, rid, {
          zoneId,
          type: r.type,
          name: r.name,
          content: r.content,
          priority: r.priority,
          ttl: r.ttl ?? 1,
        }).overrideLogicalId(rid);
      }
    };

    // One zone_setting per entry in zoneSettings. fromMap keeps the instance keys as
    // the setting ids. fromList would key them by value and recreate every instance.
    const settings = (rid: string, zoneId: string) => {
      const it = TerraformIterator.fromMap(zoneSettings);
      new ZoneSetting(this, `zone_setting_${rid}`, {
        forEach: it,
        zoneId,
        settingId: it.key,
        value: Token.asAny(it.value),
      }).overrideLogicalId(rid);
    };

    // --- waltr.tech: the zone already exists, so it is looked up, not owned.
    const publicZones = new DataCloudflareZones(this, "data_public_domain", {
      name: domains.personal,
    });
    publicZones.overrideLogicalId("public_domain");
    const publicZoneId = publicZones.result.get(0).id;

    records(publicZoneId, {
      public_githubverify: {
        type: "TXT",
        name: "_github-pages-challenge-rwaltr",
        content: "b79e49f4db1fd5edf70c1ccaf4a124",
      },
      // Was a hand-made record until now (not owned by external-dns).
      public_keybase: {
        type: "TXT",
        name: "waltr.tech",
        content:
          "keybase-site-verification=i3hgyKry6zWhKMMXBj87-yQrHAFfJOWt6sCqmG1slfk",
        ttl: 3600,
      },
    });
    new MigaduEmail(this, "public_migadu", {
      zoneId: publicZoneId,
      domain: domains.personal,
      verificationToken: "ddjnsvhm",
      resourcePrefix: "public",
      resourceIdCase: "lower",
    });
    settings("public_domain", publicZoneId);

    // --- rwalt.pro
    const prof = new Zone(this, "prof_domain", {
      name: domains.prof,
      account: { id: account.id },
    });
    prof.overrideLogicalId("prof_domain");

    records(prof.id, {
      prof_root: { type: "CNAME", name: "@", content: "rwaltr.github.io" },
      prof_www: { type: "CNAME", name: "www", content: "rwaltr.github.io" },
      prof_githubverify: {
        type: "TXT",
        name: "_github-pages-challenge-rwaltr",
        content: "8697f334fc9261ca5d28a65ce0544e",
      },
    });
    new MigaduEmail(this, "prof_migadu", {
      zoneId: prof.id,
      domain: domains.prof,
      verificationToken: "mtm4pnvs",
      resourcePrefix: "prof",
      resourceIdCase: "upper",
    });
    settings("prof_domain", prof.id);

    // --- blackphidora.com: looked up, not owned.
    const legacyZones = new DataCloudflareZones(this, "data_legacy_domain", {
      name: domains.personallegacy,
    });
    legacyZones.overrideLogicalId("legacy_domain");
    const legacyZoneId = legacyZones.result.get(0).id;

    // No zone settings here, as in the HCL.
    new MigaduEmail(this, "legacy_migadu", {
      zoneId: legacyZoneId,
      domain: domains.personallegacy,
      verificationToken: "gkkczxli",
      resourcePrefix: "legacy",
      resourceIdCase: "lower",
    });

    // --- rwwalter.com
    const family = new Zone(this, "legacyfamily", {
      name: domains.familylegacy,
      account: { id: account.id },
    });
    family.overrideLogicalId("legacyfamily");

    new MigaduEmail(this, "familylegacy_migadu", {
      zoneId: family.id,
      domain: domains.familylegacy,
      verificationToken: "gl6knkig",
      resourcePrefix: "familylegacy",
      resourceIdCase: "upper",
      autoconfig: true,
    });
    settings("legacyfamily", family.id);

    // --- Porkbun nameserver delegation. The nameservers are read back from
    // Cloudflare, so a reassignment propagates to the registrar on the next apply.
    // Register another domain at Porkbun: add it to this list and nothing else.
    //
    // The singular data source exposes name_servers. The plural one does not.
    const porkbunDomains = Object.values(domains);
    const domainIt = TerraformIterator.fromList(porkbunDomains);
    const porkbunZones = new DataCloudflareZone(this, "data_porkbun", {
      forEach: domainIt,
      filter: { name: domainIt.value, account: { id: account.id } },
    });
    porkbunZones.overrideLogicalId("porkbun");

    // for_each over a data source needs fromDataSources. fromList aborts synth with a
    // circular reference error.
    const zoneIt = TerraformIterator.fromDataSources(porkbunZones);
    new DomainNameservers(this, "porkbun_domain", {
      forEach: zoneIt,
      domain: zoneIt.key,
      nameservers: zoneIt.getList("name_servers"),
    }).overrideLogicalId("domain");
  }
}
