import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadFleet, resolveSite, sites } from "../../src/core/fleet.ts";
import { applyScript, computeChanges, parseProbe, probeScript } from "../../src/core/plan.ts";
import { absent, dir, file, packages, REFUSED } from "../../src/core/resource.ts";
import { legacyEarly, legacyLate } from "../../src/modules/legacy.ts";
import { assertOrder, desired } from "../../src/modules/index.ts";
import { cronConf, daemonConf, poolConf, vhostConf } from "../../src/modules/site.ts";
import { redisKeyWarnings, ufwRules } from "../../src/modules/server.ts";
import { aptRepo, REDIS_KEYRING, REPOS } from "../../src/modules/common.ts";

const fleet = loadFleet({ cwd: join(import.meta.dir, "..", "..", "examples", "fleet") });
const server = fleet.servers.get("web-1")!;
const shop = resolveSite(fleet, server, "shop.example.com");
const docs = resolveSite(fleet, server, "docs.example.com");
const ctx = { fleet, server, sites: sites(fleet, server), facts: { arch: "arm64" as const, codename: "noble", version: "24.04", phpRepo: true }, admin: "fornax" };

describe("example fleet", () => {
  test("loads and resolves", () => {
    expect(shop.user).toBe("shop");
    expect(docs.webRoot).toBe("/home/docs/docs.example.com/current/dist");
  });
  test("desired state has unique resource ids and a sane order", () => {
    const r = desired(fleet, server, ctx.facts);
    const ids = r.map((x) => x.id);
    expect(new Set(ids).size).toBe(ids.length);
    // apt repo before its packages, cert before the vhost that uses it
    expect(ids.indexOf("file:/etc/apt/sources.list.d/nginx.list")).toBeLessThan(ids.indexOf("packages:nginx"));
    expect(ids.indexOf("check:tls:shop.example.com")).toBeLessThan(ids.indexOf("file:/etc/nginx/sites-available/shop.example.com"));
  });
});

describe("templates", () => {
  test("laravel vhost: https, www redirect, php socket, snippet", () => {
    const v = vhostConf(shop);
    expect(v).toContain("server_name shop.example.com shop.example.net www.shop.example.com;");
    expect(v).toContain("return 301 https://shop.example.com$request_uri;");
    expect(v).toContain("ssl_certificate /etc/letsencrypt/live/shop.example.com/fullchain.pem;");
    expect(v).toContain("fastcgi_pass unix:/run/php/php8.5-fpm-shop-example-com.sock;");
    expect(v).toContain("include /etc/nginx/fornax/sites/shop.example.com/cache-assets.conf;");
    expect(v).toContain("include /etc/nginx/fornax/acme.conf;");
    expect(v.startsWith("# managed by fornax")).toBe(true);
  });
  test("redirect names go straight to the domain over http and https, and are in the certificate", () => {
    const r = { ...shop, spec: { ...shop.spec, redirects: ["shop.example.org", "www.shop.example.org"] }, certNames: [...shop.certNames, "shop.example.org", "www.shop.example.org"] };
    const v = vhostConf(r);
    expect(v).toContain("server_name shop.example.org www.shop.example.org;\n    include /etc/nginx/fornax/acme.conf;\n    location / { return 301 https://shop.example.com$request_uri; }");
    expect(v).toContain("server_name www.shop.example.com shop.example.org www.shop.example.org;");
    // served names stay served: the app's server block does not answer for them
    expect(v).toContain("server_name shop.example.com shop.example.net;\n    ssl_certificate");
    const f = loadFleet({ cwd: join(import.meta.dir, "..", "..", "examples", "fleet") });
    f.servers.get("web-1")!.sites["shop.example.com"]!.redirects = ["shop.example.org"];
    expect(resolveSite(f, f.servers.get("web-1")!, "shop.example.com").certNames).toContain("shop.example.org");
  });
  test("push-to-deploy on the site's own domain: one hook location, past basic auth and IP rules", () => {
    const v = vhostConf(shop, 9300);
    expect(v).toContain("location = /.well-known/fornax-hook {\n        auth_basic off;\n        allow all;\n        proxy_pass http://127.0.0.1:9300/fornax/hook/shop.example.com;");
    // in the public server block only, not in the pre-activation one
    expect(v.split("location = /.well-known/fornax-hook").length).toBe(2);
    expect(vhostConf(shop)).not.toContain("fornax-hook");
  });
  test("site snippets (basic auth, IP gates) guard the public names, not the local pre-activation check", () => {
    const v = vhostConf(shop);
    const [publicPart, preview] = v.split(/server \{\n    listen unix:/);
    expect(publicPart).toContain("include /etc/nginx/fornax/sites/shop.example.com/cache-assets.conf;");
    expect(preview).not.toContain("/etc/nginx/fornax/sites/shop.example.com/");
  });
  test("static vhost has no PHP", () => {
    const v = vhostConf(docs);
    expect(v).not.toContain("fastcgi_pass");
    expect(v).toContain("try_files $uri $uri/ $uri.html =404;");
  });
  test("pool: ini comment, socket owned by the nginx user", () => {
    const p = poolConf(ctx, shop);
    expect(p.startsWith("; managed by fornax")).toBe(true);
    expect(p).toContain("listen.owner = fornax");
    expect(p).toContain("listen.mode = 0660");
  });
  test("daemon and cron", () => {
    expect(daemonConf(shop, shop.spec.daemons[0]!, 0)).toContain("[program:fornax-shop-example-com-horizon]");
    expect(daemonConf(shop, shop.spec.daemons[0]!, 0)).toContain("stopwaitsecs=3600");
    expect(cronConf(shop)).toContain("* * * * * shop cd /home/shop/shop.example.com/current && php8.5 artisan schedule:run");
    expect(cronConf(docs)).toBeUndefined();
  });
  test("firewall allows ssh from anywhere in ssh mode", () => {
    expect(ufwRules(ctx)).toEqual(["allow 80/tcp", "allow 443/tcp", "allow 22/tcp"]);
  });
});

describe("plan engine", () => {
  const rs = [file("/etc/x", "hello\n", { owner: "t" }), absent("/etc/old", { owner: "t" }), packages("p", ["b", "a"], { owner: "t" })];
  test("probe output parses even without trailing newlines", () => {
    const out = "\n@@0\nmissing\n@@1\npresent\n@@2\na\n@@end\n";
    const states = parseProbe(out, rs);
    expect(states).toEqual({ "file:/etc/x": "missing", "absent:/etc/old": "present", "packages:p": "a" });
    const { changes } = computeChanges(rs, states);
    expect(changes.map((c) => [c.action, c.summary])).toEqual([
      ["create", "/etc/x"],
      ["delete", "remove /etc/old"],
      ["install", "install b"],
    ]);
  });
  test("scripts are valid bash", () => {
    for (const script of [probeScript(rs), applyScript(rs, ["8.4"])]) {
      const p = Bun.spawnSync(["bash", "-n"], { stdin: new Blob([script]) });
      expect(p.stderr.toString()).toBe("");
      expect(p.exitCode).toBe(0);
    }
  });
});

describe("paths in a home", () => {
  test("are removed by their user, not root (root's rm follows a directory the user swapped for a link)", () => {
    const r = absent("/home/shop/conf/old.ini", { owner: "t" });
    expect(r.apply).toContain("--reuid='shop'");
    expect(r.probe).toContain("--reuid='shop'");
    expect(r.apply).not.toContain("fornax_backup");
    expect(absent("/etc/old", { owner: "t" }).apply).toStartWith("fornax_nohome '/etc/old';");
  });
  test("belong to their user: root's files there are refused", () => {
    expect(() => file("/home/shop/x.conf", "x", { owner: "t" })).toThrow("must belong to shop");
    expect(() => file("/home/shop/../docs/x.conf", "x", { owner: "t", user: "shop:shop" })).toThrow("home of docs");
    expect(file("/home/shop/x.conf", "x", { owner: "t", user: "shop:shop" }).apply).toContain("--reuid='shop'");
  });
  // the user writes the file with its own group and cannot hand it to another: every plan showed it again
  test("belong to their user's own group too: another group would never be reached", () => {
    expect(() => file("/home/shop/x.conf", "x", { owner: "t", user: "shop:www-data" })).toThrow("not shop:www-data");
    expect(() => dir("/home/shop/public", { owner: "t", user: "shop:www-data" })).toThrow("not shop:www-data");
    expect(file("/home/shop/x.conf", "x", { owner: "t", user: "shop" }).desired).toEndWith(" shop:shop");
  });
});

describe("the cleanup of the old name (anvil) in the homes", () => {
  const legacyCtx = { ...ctx, facts: { ...ctx.facts, legacy: true } };
  // a home owned by root (or by a uid no account has) was entered as root: rm -rf followed its links
  test("enters only a real home of a real account, never as root", () => {
    const late = legacyLate(legacyCtx)[0]!.apply;
    expect(late).not.toContain('--reuid="$(stat -c %U');
    expect(late).toContain('[ "$uid" -ne 0 ] || continue');
    expect(late).toContain('getent passwd "$uid"');
    const early = legacyEarly(legacyCtx)[0]!.apply;
    expect(early).toContain('[ ! -L "$h" ] && [ "$(stat -c %u "$h")" -ne 0 ] && getent passwd');
  });
});

describe("homes without their user", () => {
  test("a probe that refuses to look stops the plan, naming user and path", () => {
    const r = absent("/home/shop/conf/old.ini", { owner: "t" });
    const out = `\n@@0\n${REFUSED} refusing to touch /home/shop/conf/old.ini as root: user shop does not exist, but /home/shop is still there\n@@end\n`;
    expect(() => parseProbe(out, [r])).toThrow("user shop does not exist");
  });
  test("a site purge removes its home as a whole, not file by file", () => {
    const files = [{ path: `/home/${shop.user}/x.ini`, content: "x", mode: "0644", owner: `${shop.user}:${shop.user}`, handler: "auto" }, { path: "/etc/shop.ini", content: "x", mode: "0644", owner: "root:root", handler: "auto" }];
    const gone = (purge: boolean) => {
      const spec = { ...server.sites["shop.example.com"]!, state: "absent", purge, files };
      return desired(fleet, { ...server, sites: { ...server.sites, "shop.example.com": spec } } as typeof server, ctx.facts).map((x) => x.id);
    };
    expect(gone(true)).not.toContain(`absent:/home/${shop.user}/x.ini`);
    expect(gone(true)).toContain("absent:/etc/shop.ini");
    expect(gone(false)).toContain(`absent:/home/${shop.user}/x.ini`);
  });
});

/** web-1 with Redis from the given source (undefined: no Redis on the server). */
const withRedis = (source?: "distro" | "official") => ({
  ...server,
  services: [...server.services.filter((x) => x !== "redis"), ...(source ? (["redis"] as const) : [])],
  redis: { ...server.redis, source: source ?? "distro" },
});

describe("apt keys", () => {
  test("Redis uses the replacement Debian signing key for both the probe and the download", () => {
    const [key, source] = aptRepo(ctx, REPOS.redis!, "t");
    const fingerprint = "7D18B3118601AE8E7164060C1DAFBC586C45B649";

    expect(key!.probe).toContain(`'${fingerprint}'`);
    expect(key!.apply).toContain("'https://packages.redis.io/keys/deb'");
    expect(key!.apply).toContain(`'${fingerprint}'`);
    expect(source!.content).toContain("deb [signed-by=/etc/apt/keyrings/redis.gpg] https://packages.redis.io/deb noble main");
  });

  test("Redis is installed only after apt-get update ran with the new key", () => {
    const r = desired(fleet, withRedis("official"), ctx.facts);
    const changed = r.filter((x) => x.id === "check:apt-key:redis" || x.id === "check:redis-official");
    const steps = applyScript(changed).split("@@step 1/2 check:apt-key:redis")[1]!;

    expect(changed.length).toBe(2);
    const flush = steps.indexOf("\nfornax_flush\n");
    expect(steps.indexOf("fornax_pending 'apt'")).toBeGreaterThan(-1);
    expect(flush).toBeGreaterThan(steps.indexOf("fornax_pending 'apt'"));
    expect(flush).toBeLessThan(steps.indexOf("install -y -qq redis-server"));
  });

  test("a compromised Redis key is replaced before any package step, once; a fresh server gets the key after gnupg", () => {
    const ids = (oldRedisKeys: string[]) => desired(fleet, withRedis("official"), { ...ctx.facts, oldRedisKeys }).map((x) => x.id);
    const firstPackages = (x: string[]) => x.findIndex((id) => id.startsWith("packages:"));

    const old = ids([REDIS_KEYRING]);
    expect(old.filter((id) => id === "check:apt-key:redis").length).toBe(1);
    expect(old.indexOf("check:apt-key:redis")).toBeLessThan(firstPackages(old));
    const fresh = ids(["/etc/apt/trusted.gpg.d/redis.gpg"]); // not fornax's file: nothing to replace
    expect(fresh.indexOf("check:apt-key:redis")).toBeGreaterThan(fresh.indexOf("packages:base"));
    for (const x of [old, fresh]) expect(x).not.toContain("check:redis-repo-gone");
  });

  test("servers that no longer take Redis from packages.redis.io lose fornax's source and key first", () => {
    for (const s of [withRedis("distro"), withRedis()]) {
      const ids = desired(fleet, s, { ...ctx.facts, oldRedisKeys: [REDIS_KEYRING] }).map((x) => x.id);
      expect(ids).toContain("check:redis-repo-gone");
      expect(ids.indexOf("check:redis-repo-gone")).toBeLessThan(ids.findIndex((id) => id.startsWith("packages:")));
      expect(ids).not.toContain("check:apt-key:redis");
    }
  });

  test("the Redis repo is left alone in plans of other modules and where fornax does not manage data", () => {
    const facts = { ...ctx.facts, oldRedisKeys: [REDIS_KEYRING] };
    const redis = (r: { id: string }[]) => r.map((x) => x.id).filter((id) => id === "check:redis-repo-gone" || id === "check:apt-key:redis");
    for (const source of ["distro", "official"] as const) {
      const s = withRedis(source);
      expect(redis(desired(fleet, s, facts, { modules: ["php"] }))).toEqual([]);
      expect(redis(desired(fleet, { ...s, modules: s.modules.filter((m) => m !== "data") }, facts))).toEqual([]);
      expect(redis(desired(fleet, s, facts, { modules: ["base"] })).length).toBe(1);
    }
  });

  test("the compromised Redis key in files fornax does not manage is a warning; its own file only where the plan leaves it", () => {
    const own = [REDIS_KEYRING];
    const other = ["/usr/share/keyrings/redis-archive-keyring.gpg", "/etc/apt/trusted.gpg.d/redis.gpg"];
    const warn = (s: typeof server, oldRedisKeys: string[], gone = "ok") => redisKeyWarnings(s, { ...ctx.facts, oldRedisKeys }, { "check:redis-repo-gone": gone }).join("\n");

    for (const s of [withRedis("official"), withRedis("distro"), withRedis()]) {
      expect(warn(s, [])).toBe("");
      for (const path of other) expect(warn(s, [...own, ...other], "missing")).toContain(path);
      expect(warn(s, [...own, ...other], "missing")).not.toContain(REDIS_KEYRING);
    }
    expect(warn(withRedis("official"), own)).toBe(""); // replaced by the plan
    expect(warn(withRedis("distro"), own, "missing")).toBe(""); // removed by the plan
    expect(warn(withRedis("distro"), own)).toContain(REDIS_KEYRING); // a redis.list fornax did not write uses it
    const adopted = withRedis("official");
    expect(warn({ ...adopted, modules: adopted.modules.filter((m) => m !== "data") }, own)).toContain(REDIS_KEYRING);
  });

  test("a key is taken only with the fingerprints fornax knows", () => {
    const [key] = aptRepo(ctx, REPOS.nginx!, "t");
    expect(key!.probe).toContain("'573BFD6B3D8FBC641079A6ABABF5BD827BD9BF62 8540A6F18833A80E9C1653A42FD21310B49F6B46 9E9BE90EACBCDE69FE9B204CBCDCD8A38D88A2B3'");
    expect(key!.apply).toContain("apt key for nginx: expected");
    for (const repo of Object.values(REPOS)) expect(repo.fingerprints.every((f) => /^[0-9A-F]{40}$/.test(f))).toBe(true);
  });
});

describe("php source", () => {
  const PPA_LIST = "absent:/etc/apt/sources.list.d/ondrej-php.list";
  const PPA_KEY = "absent:/etc/apt/keyrings/ondrej-php.gpg";

  test("PHP comes from packages.sury.org; the frozen PPA goes before any package step, etckeeper's too", () => {
    const r = desired(fleet, server, ctx.facts);
    const ids = r.map((x) => x.id);
    const source = r.find((x) => x.id === "file:/etc/apt/sources.list.d/sury-php.list");

    expect(source?.content).toContain("deb [signed-by=/etc/apt/keyrings/sury-php.gpg] https://packages.sury.org/php/ noble main");
    expect(r.find((x) => x.id === "check:apt-key:sury-php")?.probe).toContain("'15058500A0235D97F5D10063B188E2B695BD4743'");
    expect(r.filter((x) => x.id === PPA_LIST || x.id === PPA_KEY).map((x) => [x.owner, x.handler])).toEqual([["base", "apt"], ["base", "apt"]]);
    const firstPackages = ids.findIndex((id) => id.startsWith("packages:"));
    expect(ids.indexOf(PPA_LIST)).toBeLessThan(firstPackages);
    expect(ids.indexOf(PPA_LIST)).toBeLessThan(ids.indexOf("file:/etc/apt/sources.list.d/sury-php.list"));
  });

  test("without the base module the php module retires the PPA itself", () => {
    const noBase = { ...server, modules: server.modules.filter((m) => m !== "base") };

    const r = desired(fleet, noBase, ctx.facts);

    expect(r.filter((x) => x.id === PPA_LIST || x.id === PPA_KEY).map((x) => x.owner)).toEqual(["php", "php"]);
  });

  test("where packages.sury.org does not serve the release, no PHP source is written but the PPA still goes", () => {
    const ids = desired(fleet, server, { ...ctx.facts, phpRepo: false }).map((x) => x.id);

    expect(ids).not.toContain("file:/etc/apt/sources.list.d/sury-php.list");
    expect(ids).toContain(PPA_LIST);
  });
});

describe("retired files", () => {
  test("a link in sites-enabled goes before the file it points to (each retire validates nginx first)", () => {
    const retire = ["/etc/nginx/sites-available/old.example.com", "/etc/nginx/sites-enabled/old.example.com"];
    const withRetire = { ...server, sites: { ...server.sites, "shop.example.com": { ...server.sites["shop.example.com"]!, retire } } };
    const ids = desired(fleet, withRetire, ctx.facts).map((x) => x.id);
    expect(ids.indexOf("absent:/etc/nginx/sites-enabled/old.example.com")).toBeLessThan(ids.indexOf("absent:/etc/nginx/sites-available/old.example.com"));
  });
});

describe("order of steps", () => {
  const facts = { ...ctx.facts };
  test("single sites on a server fornax never set up are refused, with provision next", () => {
    expect(() => assertOrder(server, facts, { modules: [], sites: ["shop.example.com"] })).toThrow("not set up yet");
    try {
      assertOrder(server, facts, { modules: [], sites: ["shop.example.com"] });
    } catch (e) {
      expect((e as { next?: string }).next).toBe("fornax server provision web-1");
    }
  });
  test("a server still under fornax's old name is sent to the full plan that moves it, not to provision", () => {
    const legacy = { ...facts, legacy: true };
    const scope = { modules: [], sites: ["shop.example.com"] };
    expect(() => assertOrder(server, legacy, scope)).not.toThrow();
    try {
      desired(fleet, server, legacy, scope);
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({ code: "legacy_layout", next: "fornax plan web-1" });
    }
  });
  test("the whole server, its modules, a set-up server and servers without fornax's web stack pass", () => {
    expect(() => assertOrder(server, facts, { modules: [], sites: [] })).not.toThrow();
    expect(() => assertOrder(server, facts, { modules: ["base", "access"], sites: [] })).not.toThrow();
    expect(() => assertOrder(server, { ...facts, provisioned: true }, { modules: [], sites: ["shop.example.com"] })).not.toThrow();
    expect(() => assertOrder({ ...server, modules: [] }, facts, { modules: [], sites: ["shop.example.com"] })).not.toThrow();
  });
});
