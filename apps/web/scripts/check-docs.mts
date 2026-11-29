// Keeps the versioned architecture and public API documents in step with the code they describe.
// Uses only Node.js and git. Run with `mise run docs:check`.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import { z } from "zod";

const root = process.cwd();
const architectureFile = "docs/architecture.md";
const publicApiFile = "docs/public-api.md";
const openApiFile = "apps/web/openapi.json";
const schemaFile = "apps/web/src/db/schema.ts";
const files = [architectureFile, publicApiFile];
const methods = new Set(["get", "post", "put", "patch", "delete"]);

const pathRoots = [
	"apps/",
	"docs/",
	".github/",
	".agents/",
	"packages/",
	"scripts/",
	"tools/",
	"compose.yaml",
	".mise.toml",
	"AGENTS.md",
	"DESIGN.md",
	"GLOSSARY.md",
	"README.md",
	"PRODUCT.md",
];

const failures: string[] = [];

function fail(message: string): void {
	failures.push(message);
}

function pass(message: string): void {
	console.log(`PASS ${message}`);
}

function setsAgree(expected: Set<string>, actual: Set<string>, description: string): boolean {
	const missing = [...expected].filter((item) => !actual.has(item)).toSorted();

	const extra = [...actual].filter((item) => !expected.has(item)).toSorted();

	if (missing.length > 0 || extra.length > 0) {
		fail(
			`${description}; missing ${missing.join(", ") || "none"}; extra ${extra.join(", ") || "none"}`,
		);

		return false;
	}

	return true;
}

/** Every tracked path, so a reference to a local-only file is rejected without naming it. */
const tracked = new Set(
	execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
		.split("\0")
		.filter(Boolean),
);

/** Ignored paths are local only; new versioned files may still be untracked in a worktree. */
const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
	cwd: root,
	encoding: "utf8",
})
	.split("\0")
	.filter(Boolean);

const versionedFiles = new Set([...tracked, ...untracked]);

function versioned(reference: string, where: string): void {
	const isDirectory = reference.endsWith("/");

	const path = reference
		.replace(/\/+$/u, "")
		.replaceAll(/\/{2,}/gu, "/")
		.replace(/^\.\//u, "");

	if (path === "" || path.startsWith("/") || path.includes("..")) {
		fail(`${where}: not a versioned relative path: ${reference}`);

		return;
	}

	if (path.includes("*")) {
		const directory = path.slice(0, path.indexOf("*")).replace(/\/+$/u, "");

		if ([...versionedFiles].some((file) => file.startsWith(`${directory}/`))) {
			return;
		}

		fail(`${where}: no versioned file matches ${reference}`);

		return;
	}

	if (isDirectory) {
		if ([...versionedFiles].some((file) => file.startsWith(`${path}/`))) {
			return;
		}

		fail(`${where}: no versioned file under ${reference}`);

		return;
	}

	if (versionedFiles.has(path)) {
		return;
	}

	fail(`${where}: ${reference} is not a versioned file`);
}

function checkReferences(text: string, file: string): void {
	for (const match of text.matchAll(/`([^`\n]+)`/gu)) {
		const candidate = (match[1] ?? "").trim();

		if (pathRoots.some((prefix) => candidate.startsWith(prefix))) {
			versioned(candidate, `${file} code span`);
		}
	}

	for (const match of text.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu)) {
		const target = (match[1] ?? "").split("#")[0] ?? "";

		if (target === "" || /^[a-z][a-z0-9+.-]*:/iu.test(target)) {
			continue;
		}

		versioned(posix.normalize(posix.join("docs", target)), `${file} link`);
	}
}

function checkMermaid(text: string, file: string): number {
	let open: number | undefined;
	let blocks = 0;

	for (const [index, line] of text.split("\n").entries()) {
		const trimmed = line.trim();

		if (!trimmed.startsWith("```")) {
			continue;
		}

		if (open === undefined) {
			open = index + 1;

			if (trimmed === "```mermaid") {
				blocks += 1;
			}
		} else {
			if (trimmed !== "```") {
				fail(`${file}:${open} unclosed fence, found ${trimmed} at line ${index + 1}`);
			}

			open = undefined;
		}
	}

	if (open !== undefined) {
		fail(`${file}:${open} unclosed fence`);
	}

	if (blocks === 0) {
		fail(`${file}: no Mermaid diagram`);
	}

	return blocks;
}

function checkEnglish(text: string, file: string): void {
	if (/[ěščřžýáíéúůňďťóĚŠČŘŽÝÁÍÉÚŮŇĎŤÓ]/u.test(text)) {
		fail(`${file}: prose is not entirely in English`);
	}
}

/** Normalize a path written relative to the API base so it matches the committed document. */
function apiPath(path: string): string {
	const withoutQuery = path.split("?")[0] ?? "";

	return withoutQuery.startsWith("/api/v1")
		? withoutQuery.slice("/api/v1".length) || "/"
		: withoutQuery;
}

const openApiSchema = z.object({
	paths: z.record(z.string(), z.record(z.string(), z.object({ operationId: z.string() }))),
});

type OpenApiDocument = z.infer<typeof openApiSchema>;

function checkInventory(text: string, document: OpenApiDocument): void {
	const expected = new Set<string>();

	for (const [path, operations] of Object.entries(document.paths)) {
		for (const method of Object.keys(operations)) {
			if (methods.has(method)) {
				expected.add(`${method.toUpperCase()} ${path}`);
			}
		}
	}

	const actual = new Set<string>();

	for (const match of text.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[A-Za-z0-9_{}./-]+)/gu)) {
		actual.add(`${match[1] ?? ""} ${apiPath(match[2] ?? "")}`);
	}

	if (setsAgree(expected, actual, `${publicApiFile}: inventory differs from ${openApiFile}`)) {
		pass(`API inventory matches ${openApiFile}: ${expected.size} operations`);
	}

	const operationIds = Object.values(document.paths).flatMap((operations) =>
		Object.values(operations).map((operation) => operation.operationId),
	);

	const undocumented = operationIds.filter((id) => !text.includes(`\`${id}\``));

	if (undocumented.length > 0) {
		fail(`${publicApiFile}: undocumented operation ids: ${undocumented.join(", ")}`);
	} else {
		pass(`All ${operationIds.length} operation ids are documented`);
	}
}

function checkEntities(text: string, schema: string): void {
	const entities = new Set<string>();

	for (const block of text.matchAll(/```mermaid\s+erDiagram[^\n]*\n([\s\S]*?)```/gu)) {
		for (const match of (block[1] ?? "").matchAll(/^\s{4}([a-z][a-z0-9_]*)\s*\{/gmu)) {
			entities.add(match[1] ?? "");
		}
	}

	const tables = new Set<string>();

	for (const match of schema.matchAll(/pgTable\(\s*"([^"]+)"\s*,/gu)) {
		tables.add(match[1] ?? "");
	}

	if (
		setsAgree(tables, entities, `${architectureFile}: entity diagrams differ from ${schemaFile}`)
	) {
		pass(`Entity diagrams match ${schemaFile}: ${tables.size} tables`);
	}
}

for (const file of files) {
	if (!existsSync(join(root, file))) {
		fail(`${file} is missing`);
	}
}

if (failures.length === 0) {
	const architecture = readFileSync(join(root, architectureFile), "utf8");
	const api = readFileSync(join(root, publicApiFile), "utf8");

	const parsed: unknown = JSON.parse(readFileSync(join(root, openApiFile), "utf8"));

	const schema = readFileSync(join(root, schemaFile), "utf8");

	for (const [file, text] of [
		[architectureFile, architecture],
		[publicApiFile, api],
	] as const) {
		checkReferences(text, file);
		checkEnglish(text, file);
		checkMermaid(text, file);
	}

	const result = openApiSchema.safeParse(parsed);

	if (result.success) {
		checkInventory(api, result.data);
		checkEntities(architecture, schema);
		pass("All cited files are versioned and every diagram is a closed Mermaid block");
	} else {
		fail(`${openApiFile}: no paths object`);
	}
}

if (failures.length > 0) {
	for (const message of failures) {
		console.error(`FAIL ${message}`);
	}

	process.exitCode = 1;
}
