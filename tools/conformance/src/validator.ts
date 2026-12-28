/**
 * Invokes the .NET OpenXmlValidator helper and parses its JSON report.
 * Requires the .NET 8 SDK and a one-time NuGet restore of DocumentFormat.OpenXml.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";

export interface ValidatorErrorSample {
  Id?: string;
  ErrorType: string;
  Part: string;
  XPath?: string;
  Description: string;
}

export interface ValidatorGroup {
  Id: string;
  ErrorType: string;
  Part: string;
  Description: string;
  XPath?: string;
  Count: number;
}

export interface ValidatorFileResult {
  Path: string;
  Bytes: number;
  DocumentType?: string;
  OpenError?: string;
  ErrorCount: number;
  SchemaErrors: number;
  SemanticErrors: number;
  PackageErrors: number;
  MarkupCompatibilityErrors: number;
  ByPart?: Record<string, number>;
  ById?: Record<string, number>;
  ByErrorType?: Record<string, number>;
  Groups?: ValidatorGroup[];
  Errors?: ValidatorErrorSample[];
}

export interface ValidatorReport {
  Validator: string;
  Package: string;
  PackageVersion: string;
  FileFormatVersions: string;
  FormatArgument: string;
  GeneratedAt: string;
  Files: ValidatorFileResult[];
  error?: string;
}

export interface RunValidatorResult {
  available: boolean;
  blocker?: string;
  report?: ValidatorReport;
}

const CONFORMANCE_DIR = join(import.meta.dir, "..");
const PROJECT_DIR = join(CONFORMANCE_DIR, "validator-dotnet");
const DLL_PATH = join(PROJECT_DIR, "bin", "Release", "net8.0", "NeoxmlConformanceValidator.dll");

async function run(
  cmd: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

export async function runOpenXmlValidator(
  files: string[],
  options: { format?: string; maxErrors?: number; maxGroups?: number; rebuild?: boolean } = {},
): Promise<RunValidatorResult> {
  const format = options.format ?? "Office2019";
  if (files.length === 0) {
    return { available: false, blocker: "no files supplied" };
  }
  const dotnetCheck = await run(["dotnet", "--version"], CONFORMANCE_DIR);
  if (dotnetCheck.code !== 0) {
    return {
      available: false,
      blocker: `dotnet not available: ${dotnetCheck.stderr.trim() || dotnetCheck.stdout.trim() || "exit " + dotnetCheck.code}`,
    };
  }
  if (options.rebuild || !existsSync(DLL_PATH)) {
    const build = await run(
      ["dotnet", "build", PROJECT_DIR, "-c", "Release", "-v", "q", "--nologo"],
      CONFORMANCE_DIR,
    );
    if (build.code !== 0) {
      return {
        available: false,
        blocker: `dotnet build failed (NuGet restore of DocumentFormat.OpenXml 3.3.0 may be offline): ${(build.stdout + "\n" + build.stderr).trim().slice(0, 1200)}`,
      };
    }
  }
  const tmp = mkdtempSync(join(tmpdir(), "neoxml-conformance-"));
  const outPath = join(tmp, "validator.json");
  try {
    const args = [
      "dotnet",
      DLL_PATH,
      "--out",
      outPath,
      "--format",
      format,
      "--max-errors",
      String(options.maxErrors ?? 60),
      "--max-groups",
      String(options.maxGroups ?? 30),
      ...files,
    ];
    const res = await run(args, CONFORMANCE_DIR);
    if (res.code !== 0 || !existsSync(outPath)) {
      return {
        available: false,
        blocker: `validator exited ${res.code}: ${(res.stderr || res.stdout).trim().slice(0, 1000)}`,
      };
    }
    const report = JSON.parse(readFileSync(outPath, "utf8")) as ValidatorReport;
    return { available: true, report };
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}
