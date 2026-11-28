import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
// The modules a program imports. The CLI may use Node; these must not.
const LIBRARY = ["index.js", "client.js", "errors.js", "webhooks.js", "runtime.js", "types.js", "version.js"];

describe("package", () => {
  test("VERSION matches package.json", async () => {
    const { VERSION } = await import("../dist/index.js");
    assert.equal(VERSION, pkg.version);
  });

  test("resolves by its own name through the exports map", async () => {
    const blueping = await import("blueping");
    for (const name of ["Blueping", "BluepingError", "verifyWebhook", "WebhookVerificationError", "DEFAULT_BASE_URL", "VERSION"]) {
      assert.ok(name in blueping, `exports ${name}`);
    }
    assert.equal(typeof blueping.Blueping, "function");
  });

  test("the library imports no Node module, so it runs on Workers, Deno and Bun", async () => {
    for (const file of LIBRARY) {
      const source = await readFile(new URL(`../dist/${file}`, import.meta.url), "utf8");
      assert.doesNotMatch(source, /from\s+["']node:/, `${file} has a static node: import`);
      assert.doesNotMatch(source, /\brequire\(/, `${file} uses require`);
      assert.doesNotMatch(source, /\bBuffer\s*\.\s*\w+|new\s+Buffer\b/, `${file} uses Buffer`);
      assert.doesNotMatch(source, /\bprocess\./, `${file} touches process outside the guarded env reader`);
    }
  });

  test("the README's CI sample tests an app's emails end to end, with one inbox per branch", async () => {
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
    const section = readme.slice(readme.indexOf("### In CI"), readme.indexOf("## Use Blueping from Claude Code"));
    const promise = section.slice(0, section.indexOf("```"));
    assert.match(promise, /test your app's emails end to end/);
    assert.match(promise, /clientId/, "next to the promise, not further down");
    assert.match(section, /inboxes\.create\(\{ clientId: /);
    assert.match(section, /waitForCode\(inbox\.id/);
  });

  test("the bin is an ES module with a node shebang", async () => {
    assert.equal(pkg.bin.blueping, "dist/cli.js");
    const source = await readFile(new URL("../dist/cli.js", import.meta.url), "utf8");
    assert.ok(source.startsWith("#!/usr/bin/env node\n"));
  });

  test("npm would publish only the build, the README and the license", async (t) => {
    let output;
    try {
      ({ stdout: output } = await promisify(execFile)("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root }));
    } catch (error) {
      return t.skip(`npm is not available: ${error.message}`);
    }
    const [{ name, files }] = JSON.parse(output);
    assert.equal(name, "blueping");
    const paths = files.map((file) => file.path).sort();
    for (const required of ["LICENSE", "README.md", "package.json", "dist/index.js", "dist/index.d.ts", "dist/cli.js"]) {
      assert.ok(paths.includes(required), `${required} is published`);
    }
    for (const skill of ["skills/blueping/SKILL.md", "skills/blueping-cli/SKILL.md"]) assert.ok(paths.includes(skill), `${skill} is published`);
    const unexpected = paths.filter((path) => !/^(dist\/.+\.(js|d\.ts)|skills\/[a-z-]+\/SKILL\.md|LICENSE|README\.md|package\.json)$/.test(path));
    assert.deepEqual(unexpected, [], "nothing else is published");
  });

  test("the skills it ships are the ones Blueping serves, and the CLI's names only commands that exist", async (t) => {
    const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
    const skill = await read("skills/blueping/SKILL.md");
    const cli = await read("skills/blueping-cli/SKILL.md");
    for (const [name, text] of [["blueping", skill], ["blueping-cli", cli]]) {
      assert.match(text, new RegExp(`^---\nname: ${name}\ndescription: .+\nlicense: .+\ncompatibility: .+\n---\n`), `${name}'s frontmatter`);
      assert.doesNotMatch(text, /[\u2013\u2014]|imessage|\bsms\b|keyword|telegram|slack/i, `${name} speaks of email alone`);
    }
    const { HELP } = await import("../dist/cli/run.js");
    const commands = [...cli.matchAll(/`npx (?:-y )?blueping ([a-z]+(?: (?:create|add))?)/g)].map((match) => match[1]);
    assert.ok(commands.length >= 10, "the skill names the commands");
    for (const command of new Set(commands)) assert.ok(HELP.includes(`blueping ${command}`), `blueping ${command} is in the CLI's help`);
    // Inside the Blueping repository, the copies are the ones src/content/agent-files.ts makes (scripts/build-skills.mjs).
    const source = new URL("../../../src/content/agent-files.ts", import.meta.url);
    let files;
    try {
      files = await import(source.href);
    } catch {
      return t.skip("outside the Blueping repository");
    }
    assert.equal(skill, files.skillMd(), "run node scripts/build-skills.mjs at the repository root");
    assert.equal(cli, files.cliSkillMd(), "run node scripts/build-skills.mjs at the repository root");
  });
});
