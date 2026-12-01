import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

async function text(rel) {
  return readFile(path.join(root, rel), "utf8");
}

function listed(source, name) {
  const match = new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\] as const`, "u").exec(source);
  assert.ok(match, `${name} not found`);
  return [...match[1].matchAll(/"([a-z_]+)"/gu)].map((row) => row[1]);
}

test("repo action names match the DSH connector", async () => {
  const source = await text("server/operations.ts");
  assert.deepEqual(listed(source, "READ_ACTIONS"), [
    "prs",
    "issues",
    "branches",
    "actions_logs",
    "commits",
    "blame",
    "pr_files",
    "pr_diff",
  ]);
  assert.deepEqual(listed(source, "WRITE_ACTIONS"), [
    "comment",
    "edit_issue",
    "pull_comment",
    "create_branch",
    "run_dispatch",
    "run_cancel",
    "run_rerun",
    "delete_run",
    "delete_branch",
    "create_tag",
    "set_labels",
    "add_assignees",
    "issue_create",
    "issue_state",
    "pr_create",
    "pr_merge",
  ]);
});

test("Cloudflare action names match the DSH connector", async () => {
  const source = await text("server/operations.ts");
  assert.deepEqual(listed(source, "CLOUDFLARE_READ_ACTIONS"), [
    "zones",
    "dns_records",
    "waf_rules",
    "access_rules",
    "zone_settings",
    "ddos_overrides",
    "analytics",
    "security_events",
    "botnet_feed",
  ]);
  assert.deepEqual(listed(source, "CLOUDFLARE_WRITE_ACTIONS"), [
    "dns_record_create",
    "dns_record_patch",
    "dns_record_delete",
    "waf_rule_set",
    "waf_rule_add",
    "waf_rule_patch",
    "waf_rule_delete",
    "access_rule_create",
    "access_rule_patch",
    "access_rule_delete",
    "zone_setting_edit",
    "ddos_override_set",
  ]);
});

test("the Cloudflare adapter is shared, not re-implemented in the dispatch", async () => {
  const source = await text("server/operations.ts");
  const adapter = await text("server/providers/cloudflare.ts");
  assert.match(source, /createCloudflare/);
  assert.match(adapter, /export function createCloudflare/);
  assert.match(adapter, /CLOUDFLARE_SCOPE_IDS/);
});

test("connector_push exposes the DSH parameters and safe dry-run default", async () => {
  const source = await text("index.server.ts");
  const start = source.indexOf('name: "connector_push"');
  assert.notEqual(start, -1);
  const block = source.slice(start, source.indexOf("const tools = [", start));
  for (const field of ["provider", "alias", "path", "owner", "repo", "ref", "private", "dryRun"]) {
    assert.match(block, new RegExp(`${field}:`, "u"));
  }
  assert.match(block, /dryRun !== false|\.dryRun === true/);
  const ops = await text("server/operations.ts");
  assert.match(ops, /GIT_ASKPASS/);
  assert.match(ops, /credential\.helper=/);
});

test("private clone and pull are normal agent tools with provider/alias/repo slots", async () => {
  const source = await text("index.server.ts");
  for (const name of ["connector_clone", "connector_pull"]) {
    const start = source.indexOf(`name: "${name}"`);
    assert.notEqual(start, -1);
    const block = source.slice(start, source.indexOf("  });", start));
    for (const field of ["provider", "alias", "owner", "repo", "path", "ref"]) {
      assert.match(block, new RegExp(`${field}:`, "u"));
    }
    assert.match(source, new RegExp(`"${name}"`, "u"));
  }
});
