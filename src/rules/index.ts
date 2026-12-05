export {
  ALLOWED_RULE_STAGE_TRANSITIONS,
  RULE_TYPES,
  computeRulesetSha256,
  createRuleDraft,
  isRuleActive,
  ruleFingerprint,
  validateClinicRule,
  type ClinicRuleType,
  type RuleDraftInput,
} from "./schema.js";

export {
  GoldenRegressionEntrySchema,
  RegressionDecisionSchema,
  RegressionIssueKindSchema,
  RuleStore,
  type ClinicRuleFile,
  type GoldenRegressionEntry,
  type GoldenRegressionInput,
  type RegressionDecision,
  type RuleStageTransitionOptions,
  type RuleStoreOptions,
} from "./store.js";

export {
  distillRule,
  distillRuleOffline,
  type DistillRuleInput,
  type DistillRuleResult,
} from "./distill.js";

export {
  backtestRule,
  type BacktestOptions,
  type BacktestReport,
  type BacktestSampleDiff,
  type RegressionContradiction,
  type RegressionScope,
} from "./backtest.js";
