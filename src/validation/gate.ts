import { resolve } from 'node:path';

export interface CoverageFile {
  path: string; totalLineCount: number; coveredLineCount: number;
  totalBranchCount: number; coveredBranchCount: number; totalFunctionCount: number; coveredFunctionCount: number;
}
/** Raw counts avoid rounding 99.999% up into a false 100% result. */
export function completeModuleCoverage(files: CoverageFile[], expectedPath: string): CoverageFile {
  const matches = files.filter(file => resolve(file.path) === resolve(expectedPath));
  if (matches.length !== 1) throw new Error(`Missing or ambiguous module coverage: ${expectedPath}`);
  const file = matches[0];
  for (const [total, covered] of [[file.totalLineCount, file.coveredLineCount], [file.totalBranchCount, file.coveredBranchCount], [file.totalFunctionCount, file.coveredFunctionCount]]) {
    if (!Number.isSafeInteger(total) || total < 0 || covered !== total) throw new Error(`Incomplete module coverage: ${expectedPath}`);
  }
  if (!file.totalLineCount || !file.totalFunctionCount) throw new Error(`Empty instrument module: ${expectedPath}`);
  return file;
}
