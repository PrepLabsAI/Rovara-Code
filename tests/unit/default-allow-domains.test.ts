// The default list a cloud install's DNS firewall allows is pinned exactly, and the names that let anyone
// upload (a bucket of any AWS account, a GitHub repository or gist of any user) are not on it. Adding an entry means changing this file on purpose, with the reason.
import { describe, expect, it } from "vitest";
import { DEFAULT_AGENT_ALLOW_DOMAINS, PRIVATE_REGISTRY_HOSTS, hostMatchesDomain, isAllowedDomain } from "@agentx/contracts";
import { VERTEX_LOCATIONS } from "../../packages/contracts/src/vertex-locations.js";
import { hostAlreadyAllowed } from "../../packages/broker/src/core/environment/host-refusal.js";

const EXACT_LIST = [
  "*.compute.internal", "*.ec2.internal", "*.42.10.in-addr.arpa",
  "github.com", "ghcr.io", "*.ghcr.io", "pkg-containers.githubusercontent.com",
  "raw.githubusercontent.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com", "codeload.github.com",
  "registry.npmjs.org", "registry.yarnpkg.com",
  "pypi.org", "files.pythonhosted.org",
  "crates.io", "*.crates.io",
  "proxy.golang.org", "sum.golang.org",
  "repo.maven.apache.org", "repo1.maven.org",
  "rubygems.org", "*.rubygems.org",
  // P4 (owner 2026-12-16): Packagist's metadata host, NuGet's package host, and Microsoft's SDK download host (the worker's tool store: .NET 8 and 9).
  "repo.packagist.org", "api.nuget.org", "builds.dotnet.microsoft.com",
  "npm.pkg.github.com", "pkg-npm.githubusercontent.com",
  "services.gradle.org", "plugins.gradle.org", "static.rust-lang.org", "api.foojay.io", "api.adoptium.net",
  "plugins-artifacts.gradle.org",
  "downloads.gradle.org",
  "go.dev", "dl.google.com",
  "maven.pkg.github.com",
  "releases.astral.sh",
  "deb.debian.org", "security.debian.org",
  "archive.ubuntu.com", "ports.ubuntu.com", "security.ubuntu.com",
  "dl-cdn.alpinelinux.org",
  "registry-1.docker.io", "auth.docker.io", "production.cloudflare.docker.com", "production.cloudfront.docker.com",
  "docker-images-prod.6aa30f8b08e16409b46e0173d6de2f56.r2.cloudflarestorage.com",
  "docker-images-prod.s3.dualstack.us-east-1.amazonaws.com",
  "mcr.microsoft.com", "*.data.mcr.microsoft.com", "nodejs.org",
  "api.anthropic.com", "api.openai.com", "chatgpt.com", "auth.openai.com", "openrouter.ai",
  "slack.com", "*.slack.com", "api.linear.app", "mcp.linear.app", "*.atlassian.net", "app.asana.com",
];
// The named group "Google Vertex AI" (owner 2026-11-17), after the base names: the global host, one host per Vertex location, the Gemini API and Google's three token hosts.
const VERTEX_GROUP_HOSTS = [
  "aiplatform.googleapis.com", ...VERTEX_LOCATIONS.map((location) => `${location}-aiplatform.googleapis.com`),
  "generativelanguage.googleapis.com", "oauth2.googleapis.com", "sts.googleapis.com", "iamcredentials.googleapis.com",
];

describe("the default allow-list", () => {
  it("is exactly this list", () => {
    expect([...DEFAULT_AGENT_ALLOW_DOMAINS]).toEqual([...EXACT_LIST, ...VERTEX_GROUP_HOSTS]);
  });

  it("pins the Vertex AI locations by hand: the list is not whatever the catalog constant holds", () => {
    expect(VERTEX_LOCATIONS).toHaveLength(45);
    expect([...VERTEX_LOCATIONS].sort().join(" ")).toBe(
      "africa-south1 asia-east1 asia-east2 asia-northeast1 asia-northeast2 asia-northeast3 asia-south1 asia-south2 asia-southeast1 asia-southeast2 australia-southeast1 australia-southeast2 eu europe-central2 europe-north1 europe-north2 europe-southwest1 europe-west1 europe-west10 europe-west12 europe-west2 europe-west3 europe-west4 europe-west6 europe-west8 europe-west9 me-central1 me-central2 me-west1 northamerica-northeast1 northamerica-northeast2 northamerica-south1 southamerica-east1 southamerica-west1 us us-central1 us-east1 us-east4 us-east5 us-south1 us-west1 us-west2 us-west3 us-west4 us-west8",
    );
  });

  it("lets the Vertex AI, Gemini and Google token hosts through, by the way the firewall and the broker read the list", () => {
    for (const host of VERTEX_GROUP_HOSTS) {
      expect(hostMatchesDomain(host, DEFAULT_AGENT_ALLOW_DOMAINS), host).toBe(true);
      expect(hostAlreadyAllowed(host, []), host).toBe(true);
    }
  });

  it("has no wildcard over AWS or over GitHub's hosts, and every entry is a name the firewall accepts", () => {
    const forbidden = ["*.amazonaws.com", "*.aws", "amazonaws.com", "*.github.com", "*.githubusercontent.com", "*.s3.amazonaws.com", "*.r2.cloudflarestorage.com", "*.googleapis.com", "*.google.com", "googleapis.com", "*-aiplatform.googleapis.com", "*.aiplatform.googleapis.com", "*.storage.googleapis.com"];
    for (const entry of forbidden) expect(DEFAULT_AGENT_ALLOW_DOMAINS, entry).not.toContain(entry);
    for (const entry of DEFAULT_AGENT_ALLOW_DOMAINS) {
      // AWS: no name at all, except Docker Hub's one S3 layer-store bucket host (exact name; the sandbox deny list refuses it too).
      expect((entry.endsWith("amazonaws.com") && entry !== "docker-images-prod.s3.dualstack.us-east-1.amazonaws.com") || entry.endsWith(".aws"), entry).toBe(false);
      // GitHub: only the git host, the image registry's blob host, the four read-only download hosts and GitHub Packages' npm host and its tarball host, each by exact name.
      if (entry.endsWith("githubusercontent.com")) expect(["pkg-containers.githubusercontent.com", "raw.githubusercontent.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com", "pkg-npm.githubusercontent.com"]).toContain(entry);
      if (entry.endsWith("github.com")) expect(["github.com", "codeload.github.com", "npm.pkg.github.com", "maven.pkg.github.com"]).toContain(entry);
    }
    for (const entry of DEFAULT_AGENT_ALLOW_DOMAINS.filter((name) => !name.endsWith(".internal") && !name.endsWith(".in-addr.arpa"))) expect(isAllowedDomain(entry), entry).toBe(true);
  });
});

describe("private package registries and the default allow-list", () => {
  it("every host a company may hold a package token for (GitHub Packages npm and Maven, and npmjs.com) is on the list by its exact name, so an install reaches it with no staff step and no other private registry is opened", () => {
    expect(Object.keys(PRIVATE_REGISTRY_HOSTS).sort()).toEqual(["maven.pkg.github.com", "npm.pkg.github.com", "registry.npmjs.org"]);
    for (const host of Object.keys(PRIVATE_REGISTRY_HOSTS)) {
      expect(DEFAULT_AGENT_ALLOW_DOMAINS, host).toContain(host);
      expect(hostMatchesDomain(host, DEFAULT_AGENT_ALLOW_DOMAINS), host).toBe(true);
    }
    // npm's tarballs come from the registry host itself: no second npmjs.com name is needed, and no wildcard for it exists.
    expect(DEFAULT_AGENT_ALLOW_DOMAINS.filter((entry) => entry.includes("npmjs.org"))).toEqual(["registry.npmjs.org"]);
  });
});
