import { describe, expect, it, vi } from "vitest";
import {
  ALLOWED_HTTPS_HOSTS,
  extraRedirectHosts,
  isAllowedRedirect,
  keepsLastGoodCopy,
  redirectLabel,
  refusalLogLine,
  registrationRefusal,
} from "../src/remote/redirect-allowlist.js";
import { COMPANY } from "../src/business/profile.js";

/**
 * Only the redirect hosts of the MCP clients this server is meant for can
 * receive a sign-in code: claude.ai, chatgpt.com and loopback 127.0.0.1, plus
 * claude.com (Anthropic's announced Claude callback host) and the other
 * loopback spellings Claude Code and local tools use.
 */

describe("redirect allowlist", () => {
  it("allows each built-in client host", () => {
    expect(isAllowedRedirect("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(isAllowedRedirect("https://chatgpt.com/connector_platform_oauth_redirect")).toBe(true);
    expect(isAllowedRedirect("http://127.0.0.1/callback")).toBe(true);
  });

  it("allows claude.com, which Anthropic said its callback may move to", () => {
    expect(isAllowedRedirect("https://claude.com/api/mcp/auth_callback")).toBe(true);
    expect(ALLOWED_HTTPS_HOSTS).toEqual(["claude.ai", "claude.com", "chatgpt.com"]);
  });

  it("allows loopback http on any port (Claude Code, MCP Inspector and other apps on the same computer)", () => {
    for (const uri of [
      "http://127.0.0.1:54321/callback",
      "http://localhost:3118/callback",
      "http://localhost/callback",
      "http://[::1]:8080/oauth/callback",
      "http://[::1]/cb",
    ]) {
      expect(isAllowedRedirect(uri), uri).toBe(true);
    }
  });

  it("compares the parsed host without regard to case", () => {
    expect(isAllowedRedirect("https://CLAUDE.AI/api/mcp/auth_callback")).toBe(true);
    expect(isAllowedRedirect("HTTP://LOCALHOST:9000/cb")).toBe(true);
  });

  it("refuses other hosts and unsafe forms of an allowed host", () => {
    for (const uri of [
      "https://evil.example/cb",
      "https://claude.ai.evil.example/cb",
      "https://claude.ai@evil.example/cb",
      "http://claude.ai/cb",
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "com.example.app:/oauth",
    ]) {
      expect(isAllowedRedirect(uri), uri).toBe(false);
    }
  });

  it("refuses userinfo even when the host is allowed", () => {
    expect(isAllowedRedirect("https://someone@claude.ai/cb")).toBe(false);
    expect(isAllowedRedirect("https://someone:secret@chatgpt.com/cb")).toBe(false);
    expect(isAllowedRedirect("http://someone@127.0.0.1:5000/cb")).toBe(false);
  });

  it("matches the exact host: no suffix, prefix, subdomain, trailing dot or other port", () => {
    for (const uri of [
      "https://evilclaude.ai/cb",
      "https://sub.claude.ai/cb",
      "https://claude.ai./cb",
      "https://claude.ai:8443/cb",
      "https://chatgpt.com.evil.example/cb",
      "http://localhost.evil.example/cb",
      "http://127.0.0.2/cb",
      "https://localhost/cb",
      "https://127.0.0.1:5000/cb",
    ]) {
      expect(isAllowedRedirect(uri), uri).toBe(false);
    }
  });

  it("refuses what cannot be parsed", () => {
    for (const uri of ["", "not a url", "claude.ai/cb", "//claude.ai/cb", undefined, null, 42]) {
      expect(isAllowedRedirect(uri as unknown as string), String(uri)).toBe(false);
    }
  });

  describe("EXTRA_REDIRECT_HOSTS", () => {
    it("adds exact https hosts, separated by commas or spaces, in any case", () => {
      const extra = " App.Example , other.example\nthird.example ";
      expect([...extraRedirectHosts(extra)].sort()).toEqual(["app.example", "other.example", "third.example"]);
      expect(isAllowedRedirect("https://app.example/cb", extra)).toBe(true);
      expect(isAllowedRedirect("https://third.example/oauth", extra)).toBe(true);
    });

    it("adds no subdomain, no plain http and no other port", () => {
      expect(isAllowedRedirect("https://sub.app.example/cb", "app.example")).toBe(false);
      expect(isAllowedRedirect("http://app.example/cb", "app.example")).toBe(false);
      expect(isAllowedRedirect("https://app.example:8443/cb", "app.example")).toBe(false);
    });

    it("ignores entries that are not plain host names (fewer hosts, never more)", () => {
      const extra = "https://scheme.example, *.wild.example, path.example/cb, user@at.example, bare, , good.example";
      expect([...extraRedirectHosts(extra)]).toEqual(["good.example"]);
      expect(isAllowedRedirect("https://scheme.example/cb", extra)).toBe(false);
      expect(isAllowedRedirect("https://x.wild.example/cb", extra)).toBe(false);
      expect(isAllowedRedirect("https://path.example/cb", extra)).toBe(false);
    });

    it("is empty when unset or blank", () => {
      expect(extraRedirectHosts(undefined).size).toBe(0);
      expect(extraRedirectHosts("   ").size).toBe(0);
      expect(isAllowedRedirect("https://evil.example/cb", "")).toBe(false);
    });
  });

  describe("registrationRefusal (POST /register)", () => {
    it("allows a client whose every redirect URI is allowed", () => {
      expect(registrationRefusal({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] })).toBeUndefined();
      expect(registrationRefusal({ redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"] })).toBeUndefined();
      expect(registrationRefusal({ redirect_uris: ["https://app.example/cb"] }, "app.example")).toBeUndefined();
    });

    it("refuses with RFC 7591 invalid_redirect_uri when any redirect URI is not allowed", () => {
      const refusal = registrationRefusal({
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "https://evil.example:8443/steal?x=1"],
      });
      expect(refusal).toMatchObject({ code: "invalid_redirect_uri", status: 400 });
      expect(refusal?.description).toContain("https://evil.example:8443");
      expect(refusal?.description).not.toContain("/steal");
      expect(refusal?.description).toContain(COMPANY.adminContact);
    });

    it("names every refused host once, in the error and in one log line (VS Code lists two unknown hosts)", () => {
      const vscode = ["https://insiders.vscode.dev/redirect", "https://vscode.dev/redirect", "http://127.0.0.1/", "http://127.0.0.1:33418/", "https://vscode.dev/other"];
      const logged: unknown[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((line) => void logged.push(line));
      try {
        const refusal = registrationRefusal({ redirect_uris: vscode });
        expect(refusal?.description).toContain("https://insiders.vscode.dev, https://vscode.dev.");
        expect(logged).toEqual([{ event: "redirect_refused", step: "register", redirect: "https://insiders.vscode.dev, https://vscode.dev" }]);
      } finally {
        spy.mockRestore();
      }
      // Adding only one of the two hosts is not enough; both are.
      expect(registrationRefusal({ redirect_uris: vscode }, "vscode.dev")?.description).toContain("https://insiders.vscode.dev.");
      expect(registrationRefusal({ redirect_uris: vscode }, "insiders.vscode.dev,vscode.dev")).toBeUndefined();
    });

    it("refuses a client without a list of redirect URIs", () => {
      for (const metadata of [{}, { redirect_uris: "https://claude.ai/cb" }, { redirect_uris: [] }, { redirect_uris: [42] }]) {
        expect(registrationRefusal(metadata as Record<string, unknown>), JSON.stringify(metadata)).toMatchObject({ code: "invalid_redirect_uri" });
      }
    });
  });

  describe("refusalLogLine", () => {
    it("names the event, the step and only the scheme and host, so Observability shows which host to add", () => {
      expect(refusalLogLine("authorize", "https://user:pw@evil.example/steal?code=1")).toEqual({
        event: "redirect_refused",
        step: "authorize",
        redirect: "https://evil.example",
      });
    });
  });

  describe("redirectLabel", () => {
    it("keeps only the scheme and host (and a non-default port), never userinfo, path or query", () => {
      expect(redirectLabel("https://user:pw@evil.example:8443/cb?code=1#x")).toBe("https://evil.example:8443");
      expect(redirectLabel("https://claude.ai/api/mcp/auth_callback")).toBe("https://claude.ai");
      expect(redirectLabel("http://127.0.0.1:5000/callback")).toBe("http://127.0.0.1:5000");
      expect(redirectLabel("com.example.app:/oauth")).toBe("com.example.app:");
      expect(redirectLabel("not a url")).toBe("an address that cannot be read");
    });
  });

  describe("keepsLastGoodCopy", () => {
    it("keeps a copy only for a document on the HTTPS host of an accepted app", () => {
      expect(keepsLastGoodCopy("https://claude.ai/oauth/claude-code-client-metadata")).toBe(true);
      expect(keepsLastGoodCopy("https://chatgpt.com/oauth/client.json")).toBe(true);
      expect(keepsLastGoodCopy("https://claude.com/oauth/client.json")).toBe(true);
      expect(keepsLastGoodCopy("https://cimd.example/client.json")).toBe(false);
      expect(keepsLastGoodCopy("https://claude.ai.evil.example/client.json")).toBe(false);
    });

    it("counts a host added with EXTRA_REDIRECT_HOSTS", () => {
      expect(keepsLastGoodCopy("https://cimd.example/client.json", "cimd.example")).toBe(true);
      expect(keepsLastGoodCopy("https://other.example/client.json", "cimd.example")).toBe(false);
    });

    it("never for loopback, another port, userinfo or what cannot be parsed", () => {
      expect(keepsLastGoodCopy("http://127.0.0.1:8080/client.json")).toBe(false);
      expect(keepsLastGoodCopy("http://localhost/client.json")).toBe(false);
      expect(keepsLastGoodCopy("https://claude.ai:8443/client.json")).toBe(false);
      expect(keepsLastGoodCopy("https://user@claude.ai/client.json")).toBe(false);
      expect(keepsLastGoodCopy("not a url")).toBe(false);
    });
  });
});
