import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Additive strict financial gates. Each block retains the reviewed packet's exact checks. */
export function advancedReferenceEnvironment(output:string):Record<string,string> {
  return {
    "LOAN_SEAM_GATE_OUTPUT": join(output,"loan-seam-reference"),
    "DATED_EIR_GATE_OUTPUT": join(output,"dated-eir-reference"),
    "OTC_DE_GATE_OUTPUT": join(output,"otc-de-reference"),
    "OTC_F_GATE_OUTPUT": join(output,"otc-f-reference"),
    "OTC_G_GATE_OUTPUT": join(output,"otc-g-reference"),
    "OTC_H_GATE_OUTPUT": join(output,"otc-h-reference"),
    "LOAN6A_GATE_OUTPUT": join(output,"loan6a-reference"),
    "LOAN6B1_GATE_OUTPUT": join(output,"loan6b1-reference"),
    "LOAN6B2_GATE_OUTPUT": join(output,"loan6b2-reference"),
    "LOAN6C1_GATE_OUTPUT": join(output,"loan6c1-reference"),
    "LOAN6C2_GATE_OUTPUT": join(output,"loan6c2-reference"),
    "TIPS_GATE_OUTPUT": join(output,"tips-reference"),
    "STRUCTURED_DEBT_GATE_OUTPUT": join(output,"structured-debt-reference"),
    "PRIVATE_FUND_GATE_OUTPUT": join(output,"private-fund-reference"),
    "PRIVATE_SHARES_COMPOSITION_GATE_OUTPUT": join(output,"private-shares-composition-reference"),
    "PRIVATE_SHARES_GATE_OUTPUT": join(output,"private-shares-reference"),
    "STRUCTURED_NOTES_COMPOSITION_GATE_OUTPUT": join(output,"structured-notes-composition-reference"),
    "STRUCTURED_NOTES_GATE_OUTPUT": join(output,"structured-notes-reference"),
  };
}

export const advancedProfileContracts:Readonly<Record<string,readonly string[]>> = {
  "otc-rate-option": [
    "otcHReferences"
  ],
  "loan": [
    "loan6aReferences",
    "loan6b1References",
    "loan6b2References",
    "loanSeamReferences"
  ],
  "agency-mbs": [
    "loan6c1References"
  ],
  "abs-class": [
    "loan6c2References"
  ],
  "private-fund": [
    "privateFundReferences"
  ],
  "structured-note": [
    "structuredNoteReferences",
    "structuredNoteCompositionReferences"
  ]
};

export async function verifyAdvancedReferences(root:string, output:string):Promise<Record<string,unknown>> {
  let loanSeamReferences:unknown = null;
  let datedEirReferences:unknown = null;
  let otcDeReferences:unknown = null;
  let otcFReferences:unknown = null;
  let otcGReferences:unknown = null;
  let otcHReferences:unknown = null;
  let loan6aReferences:unknown = null;
  let loan6b1References:unknown = null;
  let loan6b2References:unknown = null;
  let loan6c1References:unknown = null;
  let loan6c2References:unknown = null;
  let tipsReferences:unknown = null;
  let structuredDebtReferences:unknown = null;
  let privateFundReferences:unknown = null;
  let privateSharesCompositionReferences:unknown = null;
  let privateSharesReferences:unknown = null;
  let structuredNoteCompositionReferences:unknown = null;
  let structuredNoteReferences:unknown = null;

  {
    const datedEirReferencesReport = 'dated-eir-reference/admission-summary.json';
    const datedEirReferencesRecorded = JSON.parse(readFileSync(join(output, datedEirReferencesReport), 'utf8'));
    const { verifyEvidence: verifyDatedeirEvidence } = await import(pathToFileURL(join(root, 'test/oracles/dated-eir/verify.mjs')).href);
    const datedEirReferencesVerified = verifyDatedeirEvidence(join(output, 'dated-eir-reference'), root, '2662683202ec9978ec5e2191805693969db0010c0423c06e8371b204a43185e1');
    if (JSON.stringify(datedEirReferencesRecorded) !== JSON.stringify(datedEirReferencesVerified)) throw new Error('dated-eir evidence summary differs from strict regrade');
    const datedEirReferencesCounts = {"books": 25, "snapshotsPerMode": 147, "paths": 6, "financialAssertions": 193339, "adversarialCases": 20, "runnableFinancialMutants": 13, "sqliteDatabases": 146};
    if (datedEirReferencesVerified.status !== 'passed' || !datedEirReferencesVerified.sourceRuntimeDependencyReferenceUnchanged || !Object.entries(datedEirReferencesCounts).every(([key,value]) => datedEirReferencesVerified.counts[key] === value)) throw new Error('dated-eir mandatory complete financial gate missing');
    datedEirReferences = { status: 'passed', packetManifestSha256: '2662683202ec9978ec5e2191805693969db0010c0423c06e8371b204a43185e1', counts: datedEirReferencesVerified.counts, report: datedEirReferencesReport };
  }
  {
    const otcDeReferencesReport = 'otc-de-reference/admission-summary.json';
    const otcDeReferencesRecorded = JSON.parse(readFileSync(join(output, otcDeReferencesReport), 'utf8'));
    const { verifyEvidence: verifyOtcdeEvidence } = await import(pathToFileURL(join(root, 'test/oracles/otc-de/verify.mjs')).href);
    const otcDeReferencesVerified = verifyOtcdeEvidence(join(output, 'otc-de-reference'), root, '848f1f4062ffdae19fd79392cb5b59c2f6426790436688a0d72c084184c1e4d4');
    if (JSON.stringify(otcDeReferencesRecorded) !== JSON.stringify(otcDeReferencesVerified)) throw new Error('otc-de evidence summary differs from strict regrade');
    const otcDeReferencesCounts = {"books": 68, "snapshotsPerMode": 215, "paths": 6, "financialAssertions": 150913, "adversarialCases": 22, "runnableFinancialMutants": 13, "sqliteDatabases": 364};
    if (otcDeReferencesVerified.status !== 'passed' || !otcDeReferencesVerified.sourceRuntimeDependencyReferenceUnchanged || !Object.entries(otcDeReferencesCounts).every(([key,value]) => otcDeReferencesVerified.counts[key] === value)) throw new Error('otc-de mandatory complete financial gate missing');
    otcDeReferences = { status: 'passed', packetManifestSha256: '848f1f4062ffdae19fd79392cb5b59c2f6426790436688a0d72c084184c1e4d4', counts: otcDeReferencesVerified.counts, report: otcDeReferencesReport };
  }
  {
    const otcFReferencesReport = 'otc-f-reference/admission-summary.json';
    const otcFReferencesRecorded = JSON.parse(readFileSync(join(output, otcFReferencesReport), 'utf8'));
    const { verifyEvidence: verifyOtcfEvidence } = await import(pathToFileURL(join(root, 'test/oracles/otc-f/verify.mjs')).href);
    const otcFReferencesVerified = verifyOtcfEvidence(join(output, 'otc-f-reference'), root, '0419d2e9c420c000d1d319a994d89d4ffd568301f26748457a894afbcb48f411');
    if (JSON.stringify(otcFReferencesRecorded) !== JSON.stringify(otcFReferencesVerified)) throw new Error('otc-f evidence summary differs from strict regrade');
    const otcFReferencesCounts = {"books": 32, "snapshotsPerMode": 264, "paths": 6, "financialAssertions": 228828, "adversarialCases": 18, "runnableFinancialMutants": 13, "sqliteDatabases": 183};
    if (otcFReferencesVerified.status !== 'passed' || !otcFReferencesVerified.sourceRuntimeDependencyReferenceUnchanged || !Object.entries(otcFReferencesCounts).every(([key,value]) => otcFReferencesVerified.counts[key] === value)) throw new Error('otc-f mandatory complete financial gate missing');
    otcFReferences = { status: 'passed', packetManifestSha256: '0419d2e9c420c000d1d319a994d89d4ffd568301f26748457a894afbcb48f411', counts: otcFReferencesVerified.counts, report: otcFReferencesReport };
  }
  {
    const otcGReferencesReport = 'otc-g-reference/admission-summary.json';
    const otcGReferencesRecorded = JSON.parse(readFileSync(join(output, otcGReferencesReport), 'utf8'));
    const { verifyEvidence: verifyOtcgEvidence } = await import(pathToFileURL(join(root, 'test/oracles/otc-g/verify.mjs')).href);
    const otcGReferencesVerified = verifyOtcgEvidence(join(output, 'otc-g-reference'), root, 'cd90d2fbff13cee950c548a8475344f36597951023b90347cde8c268b0e0a696');
    if (JSON.stringify(otcGReferencesRecorded) !== JSON.stringify(otcGReferencesVerified)) throw new Error('otc-g evidence summary differs from strict regrade');
    const otcGReferencesCounts = {"books": 32, "snapshotsPerMode": 240, "paths": 6, "financialAssertions": 180876, "adversarialCases": 22, "runnableFinancialMutants": 13, "sqliteDatabases": 183};
    if (otcGReferencesVerified.status !== 'passed' || !otcGReferencesVerified.sourceRuntimeDependencyReferenceUnchanged || !Object.entries(otcGReferencesCounts).every(([key,value]) => otcGReferencesVerified.counts[key] === value)) throw new Error('otc-g mandatory complete financial gate missing');
    otcGReferences = { status: 'passed', packetManifestSha256: 'cd90d2fbff13cee950c548a8475344f36597951023b90347cde8c268b0e0a696', counts: otcGReferencesVerified.counts, report: otcGReferencesReport };
  }
  {
    const otcHReferencesReport = 'otc-h-reference/admission-summary.json';
    const otcHReferencesRecorded = JSON.parse(readFileSync(join(output, otcHReferencesReport), 'utf8'));
    const { verifyEvidence: verifyOtchEvidence } = await import(pathToFileURL(join(root, 'test/oracles/otc-h/verify.mjs')).href);
    const otcHReferencesVerified = verifyOtchEvidence(join(output, 'otc-h-reference'), root, '14d5cfabedeb9231e9a484b6ff45ecf6bc9cf1fe2001055697ff0b71e54cf736');
    if (JSON.stringify(otcHReferencesRecorded) !== JSON.stringify(otcHReferencesVerified)) throw new Error('otc-h evidence summary differs from strict regrade');
    const otcHReferencesCounts = {"books": 32, "snapshotsPerMode": 184, "paths": 6, "financialAssertions": 164748, "adversarialCases": 21, "runnableFinancialMutants": 12, "sqliteDatabases": 182};
    if (otcHReferencesVerified.status !== 'passed' || !otcHReferencesVerified.sourceRuntimeDependencyReferenceUnchanged || !Object.entries(otcHReferencesCounts).every(([key,value]) => otcHReferencesVerified.counts[key] === value)) throw new Error('otc-h mandatory complete financial gate missing');
    otcHReferences = { status: 'passed', packetManifestSha256: '14d5cfabedeb9231e9a484b6ff45ecf6bc9cf1fe2001055697ff0b71e54cf736', counts: otcHReferencesVerified.counts, report: otcHReferencesReport };
  }
  {
    const {verifyEvidence: verifyloan6aEvidence}=await import(pathToFileURL(join(root,'test/oracles/loan6a-v02/verify.mjs')).href);
    const loan6aVerified=verifyloan6aEvidence(join(output,'loan6a-reference'),root,'a8774af96915740380035e6bd9c2d94294834128ef0c63e097e29359ad5c3722');
    const loan6aRecorded=JSON.parse(readFileSync(join(output,'loan6a-reference/admission-summary.json'),'utf8'));
    if(JSON.stringify(loan6aRecorded)!==JSON.stringify(loan6aVerified)) throw new Error('loan6a full independent evidence differs');
    const loan6aExpected={"nativeBooks": 22, "nativeSnapshots": 82, "nativeAssertions": 8993, "operationalBooks": 8, "operationalSnapshots": 30, "operationalOutcomeAssertions": 3278, "transportAndLifecycleChecks": 512, "invalidCases": 45, "invalidCaseAssertions": 135, "actualFinancialMutants": 9};
    if(loan6aVerified.status!=='passed'||!loan6aVerified.sourceRuntimeDependencyReferenceUnchanged||!Object.entries(loan6aExpected).every(([key,value])=>loan6aVerified.counts[key]===value)) throw new Error('loan6a mandatory full financial gate missing');
    loan6aReferences={status:'passed',packetManifestSha256:'a8774af96915740380035e6bd9c2d94294834128ef0c63e097e29359ad5c3722',counts:loan6aVerified.counts,report:'loan6a-reference/admission-summary.json'};
  }
  {
    const {verifyEvidence: verifyloan6b1Evidence}=await import(pathToFileURL(join(root,'test/oracles/loan6b1-v02/verify.mjs')).href);
    const loan6b1Verified=verifyloan6b1Evidence(join(output,'loan6b1-reference'),root,'13ab695ece5a40e2b1c5f1bd01a1f53200631a2874436e8cf34643a807ad253a');
    const loan6b1Recorded=JSON.parse(readFileSync(join(output,'loan6b1-reference/admission-summary.json'),'utf8'));
    if(JSON.stringify(loan6b1Recorded)!==JSON.stringify(loan6b1Verified)) throw new Error('loan6b1 full independent evidence differs');
    const loan6b1Expected={"nativeBooks": 25, "nativeSnapshots": 95, "nativeAssertions": 16025, "operationalBooks": 10, "operationalSnapshots": 41, "operationalOutcomeAssertions": 6956, "transportAndLifecycleChecks": 680, "invalidCases": 62, "invalidCaseAssertions": 186, "httpInvalidCaseAssertions": 305, "lineageBooks": 1, "lineageSnapshots": 6, "lineageOutcomeAssertions": 1081, "lineageLifecycleChecks": 105, "actualFinancialMutants": 14};
    if(loan6b1Verified.status!=='passed'||!loan6b1Verified.sourceRuntimeDependencyReferenceUnchanged||!Object.entries(loan6b1Expected).every(([key,value])=>loan6b1Verified.counts[key]===value)) throw new Error('loan6b1 mandatory full financial gate missing');
    loan6b1References={status:'passed',packetManifestSha256:'13ab695ece5a40e2b1c5f1bd01a1f53200631a2874436e8cf34643a807ad253a',counts:loan6b1Verified.counts,report:'loan6b1-reference/admission-summary.json'};
  }
  {
    const {verifyEvidence: verifyloan6b2Evidence}=await import(pathToFileURL(join(root,'test/oracles/loan6b2-v03/verify.mjs')).href);
    const loan6b2Verified=verifyloan6b2Evidence(join(output,'loan6b2-reference'),root,'75bd6f6b10cd2051be0f763be9dfa6457362a831a65569105f0962ce84ed5618');
    const loan6b2Recorded=JSON.parse(readFileSync(join(output,'loan6b2-reference/admission-summary.json'),'utf8'));
    if(JSON.stringify(loan6b2Recorded)!==JSON.stringify(loan6b2Verified)) throw new Error('loan6b2 full independent evidence differs');
    const loan6b2Expected={"nativeBooks": 24, "nativeSnapshots": 65, "historySnapshots": 72, "nativeAssertions": 19101, "operationalBooks": 12, "operationalSnapshots": 35, "operationalOutcomeAssertions": 9328, "transportAndLifecycleChecks": 675, "invalidCases": 61, "invalidCaseAssertions": 183, "httpInvalidCaseAssertions": 305, "actualFinancialMutants": 14};
    if(loan6b2Verified.status!=='passed'||!loan6b2Verified.sourceRuntimeDependencyReferenceUnchanged||!Object.entries(loan6b2Expected).every(([key,value])=>loan6b2Verified.counts[key]===value)) throw new Error('loan6b2 mandatory full financial gate missing');
    loan6b2References={status:'passed',packetManifestSha256:'75bd6f6b10cd2051be0f763be9dfa6457362a831a65569105f0962ce84ed5618',counts:loan6b2Verified.counts,report:'loan6b2-reference/admission-summary.json'};
  }
  {
    const {verifyEvidence: verifyloan6c1Evidence}=await import(pathToFileURL(join(root,'test/oracles/loan6c1-v02/verify.mjs')).href);
    const loan6c1Verified=verifyloan6c1Evidence(join(output,'loan6c1-reference'),root,'6ba187fc1da2204aafda8990b0ff2edc9b7c67c818a6ef5f35a00f134bda06fa');
    const loan6c1Recorded=JSON.parse(readFileSync(join(output,'loan6c1-reference/admission-summary.json'),'utf8'));
    if(JSON.stringify(loan6c1Recorded)!==JSON.stringify(loan6c1Verified)) throw new Error('loan6c1 full independent evidence differs');
    const loan6c1Expected={"nativeBooks": 32, "nativeSnapshots": 134, "historySnapshots": 134, "nativeAssertions": 29083, "operationalBooks": 12, "operationalSnapshots": 59, "operationalOutcomeAssertions": 12550, "transportAndLifecycleChecks": 944, "invalidCases": 72, "invalidCaseAssertions": 216, "httpInvalidCaseAssertions": 332, "globalKnowledgeAssertions": 549, "typedQuoteAssertions": 88, "actualFinancialMutants": 14};
    if(loan6c1Verified.status!=='passed'||!loan6c1Verified.sourceRuntimeDependencyReferenceUnchanged||!Object.entries(loan6c1Expected).every(([key,value])=>loan6c1Verified.counts[key]===value)) throw new Error('loan6c1 mandatory full financial gate missing');
    loan6c1References={status:'passed',packetManifestSha256:'6ba187fc1da2204aafda8990b0ff2edc9b7c67c818a6ef5f35a00f134bda06fa',counts:loan6c1Verified.counts,report:'loan6c1-reference/admission-summary.json'};
  }
  {
    const {verifyEvidence: verifyloan6c2Evidence}=await import(pathToFileURL(join(root,'test/oracles/loan6c2-v02/verify.mjs')).href);
    const loan6c2Verified=verifyloan6c2Evidence(join(output,'loan6c2-reference'),root,'25a24745f09f36360cd4f1d2a141b939e4f9c9029616849c5c5d8abec514d61c');
    const loan6c2Recorded=JSON.parse(readFileSync(join(output,'loan6c2-reference/admission-summary.json'),'utf8'));
    if(JSON.stringify(loan6c2Recorded)!==JSON.stringify(loan6c2Verified)) throw new Error('loan6c2 full independent evidence differs');
    const loan6c2Expected={"nativeBooks": 27, "nativeSnapshots": 103, "historySnapshots": 103, "nativeAssertions": 30091, "operationalBooks": 13, "operationalSnapshots": 53, "operationalOutcomeAssertions": 16141, "transportAndLifecycleChecks": 872, "invalidCases": 82, "invalidCaseAssertions": 246, "httpInvalidCaseAssertions": 378, "globalKnowledgeAssertions": 575, "typedQuoteAssertions": 88, "dependentCorrectionAssertions": 19, "actualFinancialMutants": 14};
    if(loan6c2Verified.status!=='passed'||!loan6c2Verified.sourceRuntimeDependencyReferenceUnchanged||!Object.entries(loan6c2Expected).every(([key,value])=>loan6c2Verified.counts[key]===value)) throw new Error('loan6c2 mandatory full financial gate missing');
    loan6c2References={status:'passed',packetManifestSha256:'25a24745f09f36360cd4f1d2a141b939e4f9c9029616849c5c5d8abec514d61c',counts:loan6c2Verified.counts,report:'loan6c2-reference/admission-summary.json'};
  }
  {
    const tipsReport = 'tips-reference/admission-summary.json';
    const tips = JSON.parse(readFileSync(join(output, tipsReport), 'utf8'));
    const { verifyEvidence: verifyTipsEvidence } = await import(pathToFileURL(join(root,
      'test/oracles/tips-v01/verify.mjs')).href);
    const tipsVerified = await verifyTipsEvidence(join(output, 'tips-reference'), root,
      '08e3c2bd713e620fb5f4f2dbf89056818178ffecc3d93ff7e95a3c79b40bf4c8');
    if (JSON.stringify(tips) !== JSON.stringify(tipsVerified)) {
      throw new Error('TIPS summary differs from independently rechecked actual financial evidence');
    }
    if (tips.status !== 'passed' || tips.format !== 'javascript' || tips.sourceUnchanged !== true ||
      resolve(tips.candidate) !== resolve(root) || tips.sqliteIntegrityChecks !== 9 ||
      tips.operationalSqliteIntegrityChecks !== 8 || tips.financialMutationWitnesses.length !== 9 ||
      !tips.financialMutationWitnesses.every((row: { baselinePassed: boolean; completed: boolean; completedBookNumericWitnesses: number }) =>
        row.baselinePassed && row.completed && row.completedBookNumericWitnesses > 0)) {
      throw new Error('Mandatory independent TIPS financial gate is incomplete');
    }
    tipsReferences = { status: tips.status, format: tips.format, sourceUnchanged: tips.sourceUnchanged,
      sourceDigest: tips.sourceDigest, packetManifestSha256: tips.packetManifestSha256,
      upstreamPacketManifestSha256: tips.upstreamPacketManifestSha256, counts: tips.counts,
      runnableFinancialMutants: tips.financialMutationWitnesses.length,
      operationalSqliteIntegrityChecks: tips.operationalSqliteIntegrityChecks,
      sqliteIntegrityChecks: tips.sqliteIntegrityChecks, report: tipsReport };
  }
  {
    const structuredDebtReport = 'structured-debt-reference/admission-summary.json';
    const structuredDebt = JSON.parse(readFileSync(join(output, structuredDebtReport), 'utf8'));
    const { verifyEvidence: verifyStructuredDebtEvidence } = await import(pathToFileURL(join(root,
      'test/oracles/structured-debt-v01/verify.mjs')).href);
    const structuredDebtVerified = await verifyStructuredDebtEvidence(join(output, 'structured-debt-reference'), root, '6948ce46e65290d835a5c8493602baed0dc559d65a6c0f419f3f50b1bae60671');
    if (JSON.stringify(structuredDebt) !== JSON.stringify(structuredDebtVerified)) throw new Error('Structured debt summary differs from full independent evidence recheck');
    if (structuredDebt.status !== 'passed' || structuredDebt.format !== 'javascript' || !structuredDebt.sourceUnchanged ||
        resolve(structuredDebt.candidate) !== resolve(root) || structuredDebt.counts.books !== 507 ||
        structuredDebt.counts.checks !== 258841 || structuredDebt.semanticMutationWitnesses.length !== 21 ||
        structuredDebt.counts.numericMutants !== 9 || structuredDebt.counts.domainRejectionMutants !== 9 ||
        structuredDebt.counts.requiredRejectionAcceptedMutants !== 3) throw new Error('Mandatory structured debt gate incomplete');
    structuredDebtReferences = {status: structuredDebt.status, format: structuredDebt.format, sourceUnchanged: true,
      sourceDigest: structuredDebt.sourceDigest, packetManifestSha256: structuredDebt.packetManifestSha256,
      upstreamPacketManifestSha256: structuredDebt.upstreamPacketManifestSha256, counts: structuredDebt.counts,
      report: structuredDebtReport};
    // Include structuredDebtReferences in every saved validation summary.
  }
  {
    const privateFundReport='private-fund-reference/admission-summary.json';
    const {verifyEvidence:verifyPrivateFundEvidence}=await import(pathToFileURL(join(root,'test/oracles/private-fund-v02/verify.mjs')).href);
    const privateFund=verifyPrivateFundEvidence(join(output,'private-fund-reference'),root,'8459aa06cb2b1f20b50ee3308b60dcda35ed653d7c3e93ad21ed2b8be4824c86');
    if(JSON.stringify(privateFund)!==JSON.stringify(JSON.parse(readFileSync(join(output,privateFundReport),'utf8'))))throw Error('Private fund raw financial evidence differs from recorded admission');
    const privateFundCounts={records:1858,checks:524010,baseChecks:485663,detailedChecks:38347,completeCheckpointReports:1197,completeHistoryReports:287,financialMutants:14,financialKills:14,nonfinancialControls:2,integrityControls:7,independentlyVerifiedSQLiteDatabases:144};
    if(privateFund.status!=='passed'||privateFund.sourceUnchanged!==true||JSON.stringify(privateFund.counts)!==JSON.stringify(privateFundCounts)||privateFund.financialMutationWitnesses.length!==14)throw Error('Missing mandatory private fund complete financial gate');
    privateFundReferences={status:'passed',packetManifestSha256:privateFund.packetManifestSha256,sourceSealSha256:privateFund.sourceSealSha256,counts:privateFund.counts,pythonRuntime:privateFund.pythonRuntime,report:privateFundReport};
  }
  {
    const reportPath='private-shares-composition-reference/admission-summary.json';
    const {verifyEvidence}=await import(pathToFileURL(join(root,'test/oracles/private-note-composition-v01/verify.mjs')).href);
    const verified=verifyEvidence(join(output,'private-shares-composition-reference'),root,'760a202c876a66ae1cb57fefaeba6c413a0a14ae129069bb30fdfd9518314adb');
    if(JSON.stringify(verified)!==JSON.stringify(JSON.parse(readFileSync(join(output,reportPath),'utf8')))||JSON.stringify(verified.counts)!==JSON.stringify({"cases": 26, "checks": 29380, "httpCalls": 2360})||verified.status!=='passed'||verified.sourceUnchanged!==true||verified.profile!=='private')throw Error('Missing independent mixed-profile composition gate');
    privateSharesCompositionReferences={status:verified.status,profile:verified.profile,packetManifestSha256:verified.packetManifestSha256,oracleFreezeSha256:verified.oracleFreezeSha256,bindingSha256:verified.bindingSha256,captureIndexSha256:verified.captureIndexSha256,counts:verified.counts,report:reportPath};
  }
  {
    const reportPath='private-shares-reference/admission-summary.json';
    const {verifyEvidence}=await import(pathToFileURL(join(root,'test/oracles/private-shares-v02/verify.mjs')).href);
    const verified=verifyEvidence(join(output,'private-shares-reference'),root,'fc5f08dd22394646a6e25cb4c6fa6320501c8a5e8be52bdcf58e2744a2a41da3');
    if(JSON.stringify(verified)!==JSON.stringify(JSON.parse(readFileSync(join(output,reportPath),'utf8'))))throw Error('Recorded private-shares admission differs from fully hashed evidence');
    if(verified.status!=='passed'||verified.sourceUnchanged!==true||JSON.stringify(verified.counts)!==JSON.stringify({"originalCases": 188, "boundaryBooks": 36, "boundaryExecutions": 72, "financialAndOperationalChecks": 86689, "atomicCashRejections": 18, "mixedLegacyCashControls": 2, "monetaryMutants": 5, "policyRejectionMutants": 3, "actualApiRejectionMutants": 0}))throw Error('Incomplete mandatory private-shares independent gate');
    privateSharesReferences={status:verified.status,format:verified.format,sourceUnchanged:verified.sourceUnchanged,packetManifestSha256:verified.packetManifestSha256,sourceFirstFreezeSha256:verified.sourceFirstFreezeSha256,captureIndexSha256:verified.captureIndexSha256,bindingSha256:verified.bindingSha256,counts:verified.counts,report:reportPath};
  }
  {
    const reportPath='structured-notes-composition-reference/admission-summary.json';
    const {verifyEvidence}=await import(pathToFileURL(join(root,'test/oracles/private-note-composition-v01/verify.mjs')).href);
    const verified=verifyEvidence(join(output,'structured-notes-composition-reference'),root,'760a202c876a66ae1cb57fefaeba6c413a0a14ae129069bb30fdfd9518314adb');
    if(JSON.stringify(verified)!==JSON.stringify(JSON.parse(readFileSync(join(output,reportPath),'utf8')))||JSON.stringify(verified.counts)!==JSON.stringify({"cases": 35, "checks": 38167, "httpCalls": 2950})||verified.status!=='passed'||verified.sourceUnchanged!==true||verified.profile!=='note')throw Error('Missing independent mixed-profile composition gate');
    structuredNoteCompositionReferences={status:verified.status,profile:verified.profile,packetManifestSha256:verified.packetManifestSha256,oracleFreezeSha256:verified.oracleFreezeSha256,bindingSha256:verified.bindingSha256,captureIndexSha256:verified.captureIndexSha256,counts:verified.counts,report:reportPath};
  }
  {
    const reportPath='structured-notes-reference/admission-summary.json';
    const {verifyEvidence}=await import(pathToFileURL(join(root,'test/oracles/structured-notes-v02/verify.mjs')).href);
    const verified=verifyEvidence(join(output,'structured-notes-reference'),root,'57216c9de8561e35bd949903cd77e881529a10657e1f59d0c931ffe8e0514462');
    if(JSON.stringify(verified)!==JSON.stringify(JSON.parse(readFileSync(join(output,reportPath),'utf8'))))throw Error('Recorded structured-notes admission differs from fully hashed evidence');
    if(verified.status!=='passed'||verified.sourceUnchanged!==true||JSON.stringify(verified.counts)!==JSON.stringify({"originalCases": 189, "boundaryBooks": 34, "boundaryExecutions": 68, "financialAndOperationalChecks": 177084, "atomicCashRejections": 16, "mixedLegacyCashControls": 2, "monetaryMutants": 8, "policyRejectionMutants": 0, "actualApiRejectionMutants": 1}))throw Error('Incomplete mandatory structured-notes independent gate');
    structuredNoteReferences={status:verified.status,format:verified.format,sourceUnchanged:verified.sourceUnchanged,packetManifestSha256:verified.packetManifestSha256,sourceFirstFreezeSha256:verified.sourceFirstFreezeSha256,captureIndexSha256:verified.captureIndexSha256,bindingSha256:verified.bindingSha256,counts:verified.counts,report:reportPath};
  }
  {
    const loanSeamReport='loan-seam-reference/admission-summary.json';
    const {verifyEvidence:verifyLoanSeamEvidence}=await import(pathToFileURL(join(root,'test/oracles/loan-seam-v02/verify.mjs')).href);
    const loanSeam=verifyLoanSeamEvidence(join(output,'loan-seam-reference'),root,'60697a1df1af9400a4b9113a48b485c67de79c827fb3654d5bc2ce9b8d03b3cb');
    if(JSON.stringify(loanSeam)!==JSON.stringify(JSON.parse(readFileSync(join(output,loanSeamReport),'utf8'))))throw Error('Loan seam summary differs from independent full source regrade');
    const loanSeamCounts={"nativeBooks": 13, "nativeEventPrefixes": 136, "nativeDailyCloses": 91, "nativeSourceAssertions": 28215, "actualApiModes": 5, "actualApiPrefixReports": 680, "actualScopedReports": 272, "sqliteReopenBooks": 13, "transportAndLifecycleAssertions": 4828, "atomicRejections": 20, "atomicRejectionAssertions": 122, "correctionCases": 3, "knowledgePhases": 21, "correctionDailyReports": 147, "correctionHistories": 42, "atomicDependentCorrectionRejections": 3, "correctionSourceAssertions": 43302, "correctionLifecycleAssertions": 814, "semanticMutants": 14, "numericNativeMutants": 8, "financialLineageNativeMutants": 3, "acceptedInvalidWriteFinancialMutants": 3, "guardFinancialCases": 4, "sqliteDatabases": 40};
    if(loanSeam.status!=='passed'||loanSeam.sourceRuntimeDependencyReferenceUnchanged!==true||!Object.entries(loanSeamCounts).every(([key,value])=>loanSeam.counts[key]===value)||loanSeam.financialMutationWitnesses.length!==14||loanSeam.sqliteIntegrityChecks!==40)throw Error('Mandatory loan successor split/custody seam gate incomplete');
    loanSeamReferences={status:'passed',packetManifestSha256:'60697a1df1af9400a4b9113a48b485c67de79c827fb3654d5bc2ce9b8d03b3cb',referenceFreezeSHA256:loanSeam.referenceFreezeSHA256,counts:loanSeam.counts,report:loanSeamReport};
  }
  return { loanSeamReferences, datedEirReferences, otcDeReferences, otcFReferences, otcGReferences, otcHReferences, loan6aReferences, loan6b1References, loan6b2References, loan6c1References, loan6c2References, tipsReferences, structuredDebtReferences, privateFundReferences, privateSharesCompositionReferences, privateSharesReferences, structuredNoteCompositionReferences, structuredNoteReferences };
}
