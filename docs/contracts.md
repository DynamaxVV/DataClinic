# DataClinic 统一契约

由 `npm run contracts:gen` 生成，请勿手工编辑。S0 仅安装 scan、compile 及已打开闸门的只读查询 handler；其他命令声明契约，等待后续阶段实现。完整乐观锁持久化、残差证明、规则执行、独立验真及回放导出不在 S0 实现。

## 权限

```json
{
  "human-operator": [
    "scan",
    "decide",
    "distill",
    "backtest",
    "commit_rule",
    "compile",
    "verify",
    "query",
    "get_case_evidence",
    "list_quarantine_summary",
    "get_metering_summary",
    "submit_finding"
  ],
  "agent-scanner": [
    "query",
    "submit_finding"
  ],
  "downstream-agent": [
    "query",
    "get_case_evidence",
    "list_quarantine_summary",
    "get_metering_summary"
  ]
}
```

## 算子承诺

承诺是后续试算器需验证的元数据，不代表 S0 已执行残差证明。

```json
{
  "DropRedundantColumns": {
    "risk": "auto",
    "conservation": [
      "only_empty_or_sentinel_columns"
    ]
  },
  "NormalizeColumnFormat": {
    "risk": "auto",
    "conservation": [
      "numeric_equality_or_trimmed_equality_or_only_sentinel_changes"
    ]
  },
  "DeduplicateExactRows": {
    "risk": "auto",
    "conservation": [
      "content_hash_set",
      "removed_equals_duplicate_count"
    ]
  },
  "QuarantineRows": {
    "risk": "auto",
    "conservation": [
      "raw_equals_clean_plus_quarantine"
    ]
  },
  "MapDictionaryValue": {
    "risk": "escalate",
    "conservation": []
  }
}
```

## AuditChainSchema

```json
{
  "type": "object",
  "required": [
    "schema",
    "entries"
  ],
  "properties": {
    "schema": {
      "type": "string",
      "const": "dataclinic.audit-chain/v1"
    },
    "entries": {
      "type": "array",
      "items": {
        "type": "object",
        "required": [
          "seq",
          "previousHash",
          "entryHash",
          "timestamp",
          "principal",
          "command",
          "requestHash",
          "ok"
        ],
        "properties": {
          "seq": {
            "type": "integer",
            "minimum": 1
          },
          "previousHash": {
            "type": "string",
            "pattern": "^[a-f0-9]{64}$"
          },
          "entryHash": {
            "type": "string",
            "pattern": "^[a-f0-9]{64}$"
          },
          "timestamp": {
            "type": "string"
          },
          "principal": {
            "enum": [
              "human-operator",
              "agent-scanner",
              "downstream-agent"
            ]
          },
          "command": {
            "type": "string"
          },
          "requestHash": {
            "type": "string",
            "pattern": "^[a-f0-9]{64}$"
          },
          "ok": {
            "type": "boolean"
          },
          "errorCode": {
            "enum": [
              "SCHEMA_INVALID",
              "SOURCE_HASH_DRIFT",
              "STALE_CASE_VERSION",
              "ILLEGAL_TRANSITION",
              "CONSERVATION_VIOLATED",
              "AMBIGUOUS_TIE",
              "RESTRICTED_BY_PLAYBOOK",
              "OUTBOUND_BLOCKED",
              "QUERY_REJECTED",
              "CAPABILITY_REQUIRED",
              "CHAIN_BROKEN"
            ]
          },
          "jti": {
            "type": "string"
          }
        },
        "additionalProperties": false
      }
    }
  },
  "additionalProperties": false
}
```

## AuditEntrySchema

```json
{
  "type": "object",
  "required": [
    "seq",
    "previousHash",
    "entryHash",
    "timestamp",
    "principal",
    "command",
    "requestHash",
    "ok"
  ],
  "properties": {
    "seq": {
      "type": "integer",
      "minimum": 1
    },
    "previousHash": {
      "type": "string",
      "pattern": "^[a-f0-9]{64}$"
    },
    "entryHash": {
      "type": "string",
      "pattern": "^[a-f0-9]{64}$"
    },
    "timestamp": {
      "type": "string"
    },
    "principal": {
      "enum": [
        "human-operator",
        "agent-scanner",
        "downstream-agent"
      ]
    },
    "command": {
      "type": "string"
    },
    "requestHash": {
      "type": "string",
      "pattern": "^[a-f0-9]{64}$"
    },
    "ok": {
      "type": "boolean"
    },
    "errorCode": {
      "enum": [
        "SCHEMA_INVALID",
        "SOURCE_HASH_DRIFT",
        "STALE_CASE_VERSION",
        "ILLEGAL_TRANSITION",
        "CONSERVATION_VIOLATED",
        "AMBIGUOUS_TIE",
        "RESTRICTED_BY_PLAYBOOK",
        "OUTBOUND_BLOCKED",
        "QUERY_REJECTED",
        "CAPABILITY_REQUIRED",
        "CHAIN_BROKEN"
      ]
    },
    "jti": {
      "type": "string"
    }
  },
  "additionalProperties": false
}
```

## AuditReceiptSchema

```json
{
  "type": "object",
  "required": [
    "seq",
    "entryHash"
  ],
  "properties": {
    "seq": {
      "type": "integer",
      "minimum": 1
    },
    "entryHash": {
      "type": "string",
      "pattern": "^[a-f0-9]{64}$"
    }
  },
  "additionalProperties": false
}
```

## CapabilityPayloadSchema

```json
{
  "type": "object",
  "required": [
    "purpose",
    "caseId",
    "sourceSha256",
    "caseVersion",
    "exp",
    "jti"
  ],
  "properties": {
    "purpose": {
      "enum": [
        "allow_expose",
        "enforce_rule",
        "force_commit"
      ]
    },
    "caseId": {
      "type": "string",
      "minLength": 1
    },
    "sourceSha256": {
      "type": "string",
      "pattern": "^[a-f0-9]{64}$"
    },
    "caseVersion": {
      "type": "string",
      "pattern": "^sha256:[a-f0-9]{64}$"
    },
    "exp": {
      "type": "integer"
    },
    "jti": {
      "type": "string",
      "minLength": 1
    }
  },
  "additionalProperties": false
}
```

## CaseSchema

```json
{
  "type": "object",
  "required": [
    "caseId",
    "sourceSha256",
    "status",
    "updatedAt"
  ],
  "properties": {
    "caseId": {
      "type": "string",
      "minLength": 1
    },
    "sourceSha256": {
      "type": "string",
      "pattern": "^[a-f0-9]{64}$"
    },
    "status": {
      "enum": [
        "DETECTED",
        "TRIALED",
        "AUTO_APPROVED",
        "AWAITING_HUMAN",
        "APPROVED",
        "QUARANTINED",
        "REJECTED",
        "RULE_DRAFTED",
        "ARCHIVED",
        "COMPILED",
        "STALE"
      ]
    },
    "findingId": {
      "type": "string"
    },
    "evidence": {
      "type": "array",
      "items": {}
    },
    "updatedAt": {
      "type": "string"
    },
    "uiHints": {
      "type": "object",
      "patternProperties": {
        "^.*$": {}
      }
    }
  },
  "additionalProperties": false
}
```

## CaseStatus

```json
{
  "enum": [
    "DETECTED",
    "TRIALED",
    "AUTO_APPROVED",
    "AWAITING_HUMAN",
    "APPROVED",
    "QUARANTINED",
    "REJECTED",
    "RULE_DRAFTED",
    "ARCHIVED",
    "COMPILED",
    "STALE"
  ]
}
```

## CaseVersionSchema

```json
{
  "type": "string",
  "pattern": "^sha256:[a-f0-9]{64}$"
}
```

## ClinicRuleSchema

```json
{
  "anyOf": [
    {
      "type": "object",
      "required": [
        "id",
        "enabled",
        "createdAt",
        "rationale",
        "sourceCaseId",
        "stage",
        "type",
        "column"
      ],
      "properties": {
        "id": {
          "type": "string",
          "minLength": 1
        },
        "enabled": {
          "type": "boolean"
        },
        "createdAt": {
          "type": "string"
        },
        "rationale": {
          "type": "string"
        },
        "sourceCaseId": {
          "type": "string"
        },
        "stage": {
          "enum": [
            "draft",
            "backtested",
            "canary",
            "enforced",
            "archived"
          ]
        },
        "backtestSummary": {
          "type": "object",
          "required": [
            "passed",
            "failed",
            "contradictions"
          ],
          "properties": {
            "passed": {
              "type": "integer",
              "minimum": 0
            },
            "failed": {
              "type": "integer",
              "minimum": 0
            },
            "contradictions": {
              "type": "integer",
              "minimum": 0
            }
          },
          "additionalProperties": false
        },
        "type": {
          "type": "string",
          "const": "sentinel_override"
        },
        "column": {
          "type": "string"
        },
        "excludeTokens": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "includeTokens": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "id",
        "enabled",
        "createdAt",
        "rationale",
        "sourceCaseId",
        "stage",
        "type",
        "column",
        "pattern"
      ],
      "properties": {
        "id": {
          "type": "string",
          "minLength": 1
        },
        "enabled": {
          "type": "boolean"
        },
        "createdAt": {
          "type": "string"
        },
        "rationale": {
          "type": "string"
        },
        "sourceCaseId": {
          "type": "string"
        },
        "stage": {
          "enum": [
            "draft",
            "backtested",
            "canary",
            "enforced",
            "archived"
          ]
        },
        "backtestSummary": {
          "type": "object",
          "required": [
            "passed",
            "failed",
            "contradictions"
          ],
          "properties": {
            "passed": {
              "type": "integer",
              "minimum": 0
            },
            "failed": {
              "type": "integer",
              "minimum": 0
            },
            "contradictions": {
              "type": "integer",
              "minimum": 0
            }
          },
          "additionalProperties": false
        },
        "type": {
          "type": "string",
          "const": "regex_format_lock"
        },
        "column": {
          "type": "string"
        },
        "pattern": {
          "type": "string"
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "id",
        "enabled",
        "createdAt",
        "rationale",
        "sourceCaseId",
        "stage",
        "type",
        "column"
      ],
      "properties": {
        "id": {
          "type": "string",
          "minLength": 1
        },
        "enabled": {
          "type": "boolean"
        },
        "createdAt": {
          "type": "string"
        },
        "rationale": {
          "type": "string"
        },
        "sourceCaseId": {
          "type": "string"
        },
        "stage": {
          "enum": [
            "draft",
            "backtested",
            "canary",
            "enforced",
            "archived"
          ]
        },
        "backtestSummary": {
          "type": "object",
          "required": [
            "passed",
            "failed",
            "contradictions"
          ],
          "properties": {
            "passed": {
              "type": "integer",
              "minimum": 0
            },
            "failed": {
              "type": "integer",
              "minimum": 0
            },
            "contradictions": {
              "type": "integer",
              "minimum": 0
            }
          },
          "additionalProperties": false
        },
        "type": {
          "type": "string",
          "const": "range_bound"
        },
        "column": {
          "type": "string"
        },
        "min": {
          "type": "number"
        },
        "max": {
          "type": "number"
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "id",
        "enabled",
        "createdAt",
        "rationale",
        "sourceCaseId",
        "stage",
        "type",
        "leftColumn",
        "operator",
        "rightColumn"
      ],
      "properties": {
        "id": {
          "type": "string",
          "minLength": 1
        },
        "enabled": {
          "type": "boolean"
        },
        "createdAt": {
          "type": "string"
        },
        "rationale": {
          "type": "string"
        },
        "sourceCaseId": {
          "type": "string"
        },
        "stage": {
          "enum": [
            "draft",
            "backtested",
            "canary",
            "enforced",
            "archived"
          ]
        },
        "backtestSummary": {
          "type": "object",
          "required": [
            "passed",
            "failed",
            "contradictions"
          ],
          "properties": {
            "passed": {
              "type": "integer",
              "minimum": 0
            },
            "failed": {
              "type": "integer",
              "minimum": 0
            },
            "contradictions": {
              "type": "integer",
              "minimum": 0
            }
          },
          "additionalProperties": false
        },
        "type": {
          "type": "string",
          "const": "cross_col_invariant"
        },
        "leftColumn": {
          "type": "string"
        },
        "operator": {
          "enum": [
            "eq",
            "ne",
            "lt",
            "lte",
            "gt",
            "gte"
          ]
        },
        "rightColumn": {
          "type": "string"
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "id",
        "enabled",
        "createdAt",
        "rationale",
        "sourceCaseId",
        "stage",
        "type",
        "valueColumn",
        "dimensionColumn",
        "requireFilterOnAggregate"
      ],
      "properties": {
        "id": {
          "type": "string",
          "minLength": 1
        },
        "enabled": {
          "type": "boolean"
        },
        "createdAt": {
          "type": "string"
        },
        "rationale": {
          "type": "string"
        },
        "sourceCaseId": {
          "type": "string"
        },
        "stage": {
          "enum": [
            "draft",
            "backtested",
            "canary",
            "enforced",
            "archived"
          ]
        },
        "backtestSummary": {
          "type": "object",
          "required": [
            "passed",
            "failed",
            "contradictions"
          ],
          "properties": {
            "passed": {
              "type": "integer",
              "minimum": 0
            },
            "failed": {
              "type": "integer",
              "minimum": 0
            },
            "contradictions": {
              "type": "integer",
              "minimum": 0
            }
          },
          "additionalProperties": false
        },
        "type": {
          "type": "string",
          "const": "metric_mix_guard"
        },
        "valueColumn": {
          "type": "string"
        },
        "dimensionColumn": {
          "type": "string"
        },
        "requireFilterOnAggregate": {
          "type": "boolean"
        }
      },
      "additionalProperties": false
    }
  ]
}
```

## CommandSchema

```json
{
  "anyOf": [
    {
      "type": "object",
      "required": [
        "type",
        "sourcePath"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "scan"
        },
        "sourcePath": {
          "type": "string",
          "minLength": 1
        },
        "args": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "type",
        "caseId",
        "sourceSha256",
        "caseVersion",
        "to"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "decide"
        },
        "caseId": {
          "type": "string",
          "minLength": 1
        },
        "sourceSha256": {
          "type": "string",
          "pattern": "^[a-f0-9]{64}$"
        },
        "caseVersion": {
          "type": "string",
          "pattern": "^sha256:[a-f0-9]{64}$"
        },
        "to": {
          "enum": [
            "DETECTED",
            "TRIALED",
            "AUTO_APPROVED",
            "AWAITING_HUMAN",
            "APPROVED",
            "QUARANTINED",
            "REJECTED",
            "RULE_DRAFTED",
            "ARCHIVED",
            "COMPILED",
            "STALE"
          ]
        },
        "reason": {
          "type": "string",
          "minLength": 1
        },
        "privacyDecision": {
          "enum": [
            "force_exclude",
            "pseudonymize",
            "allow_expose"
          ]
        },
        "capabilityToken": {
          "type": "string",
          "minLength": 1
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "type",
        "caseId",
        "reason"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "distill"
        },
        "caseId": {
          "type": "string",
          "minLength": 1
        },
        "reason": {
          "type": "string",
          "minLength": 1
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "type",
        "ruleId"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "backtest"
        },
        "ruleId": {
          "type": "string",
          "minLength": 1
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "type",
        "caseId",
        "sourceSha256",
        "caseVersion",
        "ruleId",
        "stage"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "commit_rule"
        },
        "caseId": {
          "type": "string",
          "minLength": 1
        },
        "sourceSha256": {
          "type": "string",
          "pattern": "^[a-f0-9]{64}$"
        },
        "caseVersion": {
          "type": "string",
          "pattern": "^sha256:[a-f0-9]{64}$"
        },
        "ruleId": {
          "type": "string",
          "minLength": 1
        },
        "stage": {
          "enum": [
            "draft",
            "backtested",
            "canary",
            "enforced",
            "archived"
          ]
        },
        "force": {
          "type": "boolean"
        },
        "capabilityToken": {
          "type": "string",
          "minLength": 1
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "type",
        "sourcePath",
        "caseId",
        "sourceSha256",
        "caseVersion"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "compile"
        },
        "sourcePath": {
          "type": "string",
          "minLength": 1
        },
        "args": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "caseId": {
          "type": "string",
          "minLength": 1
        },
        "sourceSha256": {
          "type": "string",
          "pattern": "^[a-f0-9]{64}$"
        },
        "caseVersion": {
          "type": "string",
          "pattern": "^sha256:[a-f0-9]{64}$"
        },
        "allowPending": {
          "type": "boolean"
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "type",
        "duckdbPath"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "verify"
        },
        "duckdbPath": {
          "type": "string",
          "minLength": 1
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "type",
        "sql"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "query"
        },
        "sql": {
          "type": "string",
          "minLength": 1
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 50
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "type"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "get_case_evidence"
        },
        "caseId": {
          "type": "string",
          "minLength": 1
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "type"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "list_quarantine_summary"
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 50
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "type"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "get_metering_summary"
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 50
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "type",
        "selector",
        "rootCause"
      ],
      "properties": {
        "type": {
          "type": "string",
          "const": "submit_finding"
        },
        "selector": {
          "type": "object",
          "required": [
            "sql"
          ],
          "properties": {
            "sql": {
              "type": "string",
              "minLength": 1
            }
          },
          "additionalProperties": false
        },
        "rootCause": {
          "type": "string",
          "minLength": 1
        }
      },
      "additionalProperties": false
    }
  ]
}
```

## DetectionSchema

```json
{
  "type": "object",
  "required": [
    "kind",
    "by",
    "column",
    "start",
    "end",
    "confidence"
  ],
  "properties": {
    "kind": {
      "enum": [
        "PHONE",
        "EMAIL",
        "ID_CARD",
        "BANK_CARD",
        "NAME",
        "ADDRESS",
        "ACCOUNT"
      ]
    },
    "by": {
      "enum": [
        "column-rules",
        "value-rules",
        "known-values",
        "ner"
      ]
    },
    "column": {
      "type": "string"
    },
    "start": {
      "type": "integer",
      "minimum": 0
    },
    "end": {
      "type": "integer",
      "minimum": 0
    },
    "confidence": {
      "type": "number",
      "minimum": 0,
      "maximum": 1
    },
    "placeholder": {
      "type": "string",
      "pattern": "^\\{\\{(?:PHONE|EMAIL|ID_CARD|BANK_CARD|NAME|ADDRESS|ACCOUNT)_[A-Z2-7]{8}\\}\\}$"
    }
  },
  "additionalProperties": false
}
```

## ErrorCode

```json
{
  "enum": [
    "SCHEMA_INVALID",
    "SOURCE_HASH_DRIFT",
    "STALE_CASE_VERSION",
    "ILLEGAL_TRANSITION",
    "CONSERVATION_VIOLATED",
    "AMBIGUOUS_TIE",
    "RESTRICTED_BY_PLAYBOOK",
    "OUTBOUND_BLOCKED",
    "QUERY_REJECTED",
    "CAPABILITY_REQUIRED",
    "CHAIN_BROKEN"
  ]
}
```

## PiiKind

```json
{
  "enum": [
    "PHONE",
    "EMAIL",
    "ID_CARD",
    "BANK_CARD",
    "NAME",
    "ADDRESS",
    "ACCOUNT"
  ]
}
```

## PlaceholderSchema

```json
{
  "type": "string",
  "pattern": "^\\{\\{(?:PHONE|EMAIL|ID_CARD|BANK_CARD|NAME|ADDRESS|ACCOUNT)_[A-Z2-7]{8}\\}\\}$"
}
```

## Principal

```json
{
  "enum": [
    "human-operator",
    "agent-scanner",
    "downstream-agent"
  ]
}
```

## PrivacyDecision

```json
{
  "enum": [
    "force_exclude",
    "pseudonymize",
    "allow_expose"
  ]
}
```

## RepairOpSchema

```json
{
  "anyOf": [
    {
      "type": "object",
      "required": [
        "findingId",
        "reason",
        "op",
        "columns"
      ],
      "properties": {
        "findingId": {
          "type": "string",
          "minLength": 1
        },
        "reason": {
          "type": "string",
          "minLength": 1
        },
        "op": {
          "type": "string",
          "const": "DropRedundantColumns"
        },
        "columns": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "minItems": 1
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "findingId",
        "reason",
        "op",
        "column",
        "rule"
      ],
      "properties": {
        "findingId": {
          "type": "string",
          "minLength": 1
        },
        "reason": {
          "type": "string",
          "minLength": 1
        },
        "op": {
          "type": "string",
          "const": "NormalizeColumnFormat"
        },
        "column": {
          "type": "string"
        },
        "rule": {
          "enum": [
            "strip_dot_zero",
            "trim_whitespace",
            "sentinel_to_null"
          ]
        },
        "sentinelValues": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "findingId",
        "reason",
        "op",
        "column",
        "mapping"
      ],
      "properties": {
        "findingId": {
          "type": "string",
          "minLength": 1
        },
        "reason": {
          "type": "string",
          "minLength": 1
        },
        "op": {
          "type": "string",
          "const": "MapDictionaryValue"
        },
        "column": {
          "type": "string"
        },
        "mapping": {
          "type": "object",
          "patternProperties": {
            "^.*$": {
              "anyOf": [
                {
                  "type": "string"
                },
                {
                  "type": "null"
                }
              ]
            }
          }
        },
        "whereSql": {
          "type": "string"
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "findingId",
        "reason",
        "op",
        "conflictKind",
        "selector"
      ],
      "properties": {
        "findingId": {
          "type": "string",
          "minLength": 1
        },
        "reason": {
          "type": "string",
          "minLength": 1
        },
        "op": {
          "type": "string",
          "const": "QuarantineRows"
        },
        "conflictKind": {
          "type": "string"
        },
        "selector": {
          "type": "object",
          "required": [
            "sql"
          ],
          "properties": {
            "sql": {
              "type": "string",
              "minLength": 1
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "findingId",
        "reason",
        "op",
        "columns"
      ],
      "properties": {
        "findingId": {
          "type": "string",
          "minLength": 1
        },
        "reason": {
          "type": "string",
          "minLength": 1
        },
        "op": {
          "type": "string",
          "const": "DeduplicateExactRows"
        },
        "columns": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "minItems": 1
        }
      },
      "additionalProperties": false
    }
  ]
}
```

## ReplaySchema

```json
{
  "type": "object",
  "required": [
    "schema",
    "cases",
    "auditChain",
    "conservation",
    "excludedColumns",
    "meteringSummary"
  ],
  "properties": {
    "schema": {
      "type": "string",
      "const": "dataclinic.replay/v1"
    },
    "cases": {
      "type": "array",
      "items": {
        "type": "object",
        "required": [
          "caseId",
          "sourceSha256",
          "status",
          "updatedAt"
        ],
        "properties": {
          "caseId": {
            "type": "string",
            "minLength": 1
          },
          "sourceSha256": {
            "type": "string",
            "pattern": "^[a-f0-9]{64}$"
          },
          "status": {
            "enum": [
              "DETECTED",
              "TRIALED",
              "AUTO_APPROVED",
              "AWAITING_HUMAN",
              "APPROVED",
              "QUARANTINED",
              "REJECTED",
              "RULE_DRAFTED",
              "ARCHIVED",
              "COMPILED",
              "STALE"
            ]
          },
          "findingId": {
            "type": "string"
          },
          "evidence": {
            "type": "array",
            "items": {}
          },
          "updatedAt": {
            "type": "string"
          },
          "uiHints": {
            "type": "object",
            "patternProperties": {
              "^.*$": {}
            }
          }
        },
        "additionalProperties": false
      }
    },
    "auditChain": {
      "type": "object",
      "required": [
        "schema",
        "entries"
      ],
      "properties": {
        "schema": {
          "type": "string",
          "const": "dataclinic.audit-chain/v1"
        },
        "entries": {
          "type": "array",
          "items": {
            "type": "object",
            "required": [
              "seq",
              "previousHash",
              "entryHash",
              "timestamp",
              "principal",
              "command",
              "requestHash",
              "ok"
            ],
            "properties": {
              "seq": {
                "type": "integer",
                "minimum": 1
              },
              "previousHash": {
                "type": "string",
                "pattern": "^[a-f0-9]{64}$"
              },
              "entryHash": {
                "type": "string",
                "pattern": "^[a-f0-9]{64}$"
              },
              "timestamp": {
                "type": "string"
              },
              "principal": {
                "enum": [
                  "human-operator",
                  "agent-scanner",
                  "downstream-agent"
                ]
              },
              "command": {
                "type": "string"
              },
              "requestHash": {
                "type": "string",
                "pattern": "^[a-f0-9]{64}$"
              },
              "ok": {
                "type": "boolean"
              },
              "errorCode": {
                "enum": [
                  "SCHEMA_INVALID",
                  "SOURCE_HASH_DRIFT",
                  "STALE_CASE_VERSION",
                  "ILLEGAL_TRANSITION",
                  "CONSERVATION_VIOLATED",
                  "AMBIGUOUS_TIE",
                  "RESTRICTED_BY_PLAYBOOK",
                  "OUTBOUND_BLOCKED",
                  "QUERY_REJECTED",
                  "CAPABILITY_REQUIRED",
                  "CHAIN_BROKEN"
                ]
              },
              "jti": {
                "type": "string"
              }
            },
            "additionalProperties": false
          }
        }
      },
      "additionalProperties": false
    },
    "conservation": {
      "type": "object",
      "required": [
        "raw",
        "clean",
        "quarantined",
        "deduplicated"
      ],
      "properties": {
        "raw": {
          "type": "integer",
          "minimum": 0
        },
        "clean": {
          "type": "integer",
          "minimum": 0
        },
        "quarantined": {
          "type": "integer",
          "minimum": 0
        },
        "deduplicated": {
          "type": "integer",
          "minimum": 0
        }
      },
      "additionalProperties": false
    },
    "excludedColumns": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "meteringSummary": {
      "type": "object",
      "patternProperties": {
        "^.*$": {
          "type": "number"
        }
      }
    }
  },
  "additionalProperties": false
}
```

## RiskTier

```json
{
  "anyOf": [
    {
      "type": "string",
      "const": "auto"
    },
    {
      "type": "string",
      "const": "escalate"
    }
  ]
}
```

## RuleStage

```json
{
  "enum": [
    "draft",
    "backtested",
    "canary",
    "enforced",
    "archived"
  ]
}
```

## Sha256Schema

```json
{
  "type": "string",
  "pattern": "^[a-f0-9]{64}$"
}
```

## Command: scan

### 输入

```json
{
  "type": "object",
  "required": [
    "sourcePath"
  ],
  "properties": {
    "sourcePath": {
      "type": "string",
      "minLength": 1
    },
    "args": {
      "type": "array",
      "items": {
        "type": "string"
      }
    }
  },
  "additionalProperties": false
}
```

### 输出

```json
{
  "anyOf": [
    {
      "type": "object",
      "required": [
        "ok",
        "data",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": true
        },
        "data": {
          "type": "object",
          "required": [
            "sourceHash",
            "findings",
            "profile"
          ],
          "properties": {
            "sourceHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            },
            "findings": {
              "type": "array",
              "items": {
                "type": "object",
                "patternProperties": {
                  "^.*$": {}
                }
              }
            },
            "profile": {
              "type": "object",
              "patternProperties": {
                "^.*$": {}
              }
            }
          },
          "additionalProperties": true
        },
        "caseVersion": {
          "type": "string",
          "pattern": "^sha256:[a-f0-9]{64}$"
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "ok",
        "error",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": false
        },
        "error": {
          "type": "object",
          "required": [
            "code",
            "message"
          ],
          "properties": {
            "code": {
              "enum": [
                "SCHEMA_INVALID",
                "SOURCE_HASH_DRIFT",
                "STALE_CASE_VERSION",
                "ILLEGAL_TRANSITION",
                "CONSERVATION_VIOLATED",
                "AMBIGUOUS_TIE",
                "RESTRICTED_BY_PLAYBOOK",
                "OUTBOUND_BLOCKED",
                "QUERY_REJECTED",
                "CAPABILITY_REQUIRED",
                "CHAIN_BROKEN"
              ]
            },
            "message": {
              "type": "string"
            },
            "detail": {}
          },
          "additionalProperties": false
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    }
  ]
}
```

## Command: decide

### 输入

```json
{
  "type": "object",
  "required": [
    "caseId",
    "sourceSha256",
    "caseVersion",
    "to"
  ],
  "properties": {
    "caseId": {
      "type": "string",
      "minLength": 1
    },
    "sourceSha256": {
      "type": "string",
      "pattern": "^[a-f0-9]{64}$"
    },
    "caseVersion": {
      "type": "string",
      "pattern": "^sha256:[a-f0-9]{64}$"
    },
    "to": {
      "enum": [
        "DETECTED",
        "TRIALED",
        "AUTO_APPROVED",
        "AWAITING_HUMAN",
        "APPROVED",
        "QUARANTINED",
        "REJECTED",
        "RULE_DRAFTED",
        "ARCHIVED",
        "COMPILED",
        "STALE"
      ]
    },
    "reason": {
      "type": "string",
      "minLength": 1
    },
    "privacyDecision": {
      "enum": [
        "force_exclude",
        "pseudonymize",
        "allow_expose"
      ]
    },
    "capabilityToken": {
      "type": "string",
      "minLength": 1
    }
  },
  "additionalProperties": false
}
```

### 输出

```json
{
  "anyOf": [
    {
      "type": "object",
      "required": [
        "ok",
        "data",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": true
        },
        "data": {
          "type": "object",
          "required": [
            "caseVersion",
            "status"
          ],
          "properties": {
            "caseVersion": {
              "type": "string",
              "pattern": "^sha256:[a-f0-9]{64}$"
            },
            "status": {
              "enum": [
                "DETECTED",
                "TRIALED",
                "AUTO_APPROVED",
                "AWAITING_HUMAN",
                "APPROVED",
                "QUARANTINED",
                "REJECTED",
                "RULE_DRAFTED",
                "ARCHIVED",
                "COMPILED",
                "STALE"
              ]
            }
          },
          "additionalProperties": false
        },
        "caseVersion": {
          "type": "string",
          "pattern": "^sha256:[a-f0-9]{64}$"
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "ok",
        "error",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": false
        },
        "error": {
          "type": "object",
          "required": [
            "code",
            "message"
          ],
          "properties": {
            "code": {
              "enum": [
                "SCHEMA_INVALID",
                "SOURCE_HASH_DRIFT",
                "STALE_CASE_VERSION",
                "ILLEGAL_TRANSITION",
                "CONSERVATION_VIOLATED",
                "AMBIGUOUS_TIE",
                "RESTRICTED_BY_PLAYBOOK",
                "OUTBOUND_BLOCKED",
                "QUERY_REJECTED",
                "CAPABILITY_REQUIRED",
                "CHAIN_BROKEN"
              ]
            },
            "message": {
              "type": "string"
            },
            "detail": {}
          },
          "additionalProperties": false
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    }
  ]
}
```

## Command: distill

### 输入

```json
{
  "type": "object",
  "required": [
    "caseId",
    "reason"
  ],
  "properties": {
    "caseId": {
      "type": "string",
      "minLength": 1
    },
    "reason": {
      "type": "string",
      "minLength": 1
    }
  },
  "additionalProperties": false
}
```

### 输出

```json
{
  "anyOf": [
    {
      "type": "object",
      "required": [
        "ok",
        "data",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": true
        },
        "data": {
          "type": "object",
          "required": [
            "ruleId"
          ],
          "properties": {
            "ruleId": {
              "type": "string"
            }
          },
          "additionalProperties": false
        },
        "caseVersion": {
          "type": "string",
          "pattern": "^sha256:[a-f0-9]{64}$"
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "ok",
        "error",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": false
        },
        "error": {
          "type": "object",
          "required": [
            "code",
            "message"
          ],
          "properties": {
            "code": {
              "enum": [
                "SCHEMA_INVALID",
                "SOURCE_HASH_DRIFT",
                "STALE_CASE_VERSION",
                "ILLEGAL_TRANSITION",
                "CONSERVATION_VIOLATED",
                "AMBIGUOUS_TIE",
                "RESTRICTED_BY_PLAYBOOK",
                "OUTBOUND_BLOCKED",
                "QUERY_REJECTED",
                "CAPABILITY_REQUIRED",
                "CHAIN_BROKEN"
              ]
            },
            "message": {
              "type": "string"
            },
            "detail": {}
          },
          "additionalProperties": false
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    }
  ]
}
```

## Command: backtest

### 输入

```json
{
  "type": "object",
  "required": [
    "ruleId"
  ],
  "properties": {
    "ruleId": {
      "type": "string",
      "minLength": 1
    }
  },
  "additionalProperties": false
}
```

### 输出

```json
{
  "anyOf": [
    {
      "type": "object",
      "required": [
        "ok",
        "data",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": true
        },
        "data": {
          "type": "object",
          "required": [
            "passed",
            "failed",
            "contradictions"
          ],
          "properties": {
            "passed": {
              "type": "integer",
              "minimum": 0
            },
            "failed": {
              "type": "integer",
              "minimum": 0
            },
            "contradictions": {
              "type": "integer",
              "minimum": 0
            }
          },
          "additionalProperties": false
        },
        "caseVersion": {
          "type": "string",
          "pattern": "^sha256:[a-f0-9]{64}$"
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "ok",
        "error",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": false
        },
        "error": {
          "type": "object",
          "required": [
            "code",
            "message"
          ],
          "properties": {
            "code": {
              "enum": [
                "SCHEMA_INVALID",
                "SOURCE_HASH_DRIFT",
                "STALE_CASE_VERSION",
                "ILLEGAL_TRANSITION",
                "CONSERVATION_VIOLATED",
                "AMBIGUOUS_TIE",
                "RESTRICTED_BY_PLAYBOOK",
                "OUTBOUND_BLOCKED",
                "QUERY_REJECTED",
                "CAPABILITY_REQUIRED",
                "CHAIN_BROKEN"
              ]
            },
            "message": {
              "type": "string"
            },
            "detail": {}
          },
          "additionalProperties": false
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    }
  ]
}
```

## Command: commit_rule

### 输入

```json
{
  "type": "object",
  "required": [
    "caseId",
    "sourceSha256",
    "caseVersion",
    "ruleId",
    "stage"
  ],
  "properties": {
    "caseId": {
      "type": "string",
      "minLength": 1
    },
    "sourceSha256": {
      "type": "string",
      "pattern": "^[a-f0-9]{64}$"
    },
    "caseVersion": {
      "type": "string",
      "pattern": "^sha256:[a-f0-9]{64}$"
    },
    "ruleId": {
      "type": "string",
      "minLength": 1
    },
    "stage": {
      "enum": [
        "draft",
        "backtested",
        "canary",
        "enforced",
        "archived"
      ]
    },
    "force": {
      "type": "boolean"
    },
    "capabilityToken": {
      "type": "string",
      "minLength": 1
    }
  },
  "additionalProperties": false
}
```

### 输出

```json
{
  "anyOf": [
    {
      "type": "object",
      "required": [
        "ok",
        "data",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": true
        },
        "data": {
          "type": "object",
          "required": [
            "ruleId",
            "stage"
          ],
          "properties": {
            "ruleId": {
              "type": "string"
            },
            "stage": {
              "enum": [
                "draft",
                "backtested",
                "canary",
                "enforced",
                "archived"
              ]
            }
          },
          "additionalProperties": false
        },
        "caseVersion": {
          "type": "string",
          "pattern": "^sha256:[a-f0-9]{64}$"
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "ok",
        "error",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": false
        },
        "error": {
          "type": "object",
          "required": [
            "code",
            "message"
          ],
          "properties": {
            "code": {
              "enum": [
                "SCHEMA_INVALID",
                "SOURCE_HASH_DRIFT",
                "STALE_CASE_VERSION",
                "ILLEGAL_TRANSITION",
                "CONSERVATION_VIOLATED",
                "AMBIGUOUS_TIE",
                "RESTRICTED_BY_PLAYBOOK",
                "OUTBOUND_BLOCKED",
                "QUERY_REJECTED",
                "CAPABILITY_REQUIRED",
                "CHAIN_BROKEN"
              ]
            },
            "message": {
              "type": "string"
            },
            "detail": {}
          },
          "additionalProperties": false
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    }
  ]
}
```

## Command: compile

### 输入

```json
{
  "type": "object",
  "required": [
    "sourcePath",
    "caseId",
    "sourceSha256",
    "caseVersion"
  ],
  "properties": {
    "sourcePath": {
      "type": "string",
      "minLength": 1
    },
    "args": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "caseId": {
      "type": "string",
      "minLength": 1
    },
    "sourceSha256": {
      "type": "string",
      "pattern": "^[a-f0-9]{64}$"
    },
    "caseVersion": {
      "type": "string",
      "pattern": "^sha256:[a-f0-9]{64}$"
    },
    "allowPending": {
      "type": "boolean"
    }
  },
  "additionalProperties": false
}
```

### 输出

```json
{
  "anyOf": [
    {
      "type": "object",
      "required": [
        "ok",
        "data",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": true
        },
        "data": {
          "type": "object",
          "required": [
            "meta",
            "cleanViewDdl",
            "dryRun"
          ],
          "properties": {
            "meta": {
              "type": "object",
              "required": [
                "source_sha256",
                "clean_row_count",
                "quarantined_conflict_rows",
                "excluded_sensitive_columns"
              ],
              "properties": {
                "source_sha256": {
                  "type": "string",
                  "pattern": "^[a-f0-9]{64}$"
                },
                "clean_row_count": {
                  "type": "integer",
                  "minimum": 0
                },
                "quarantined_conflict_rows": {
                  "type": "integer",
                  "minimum": 0
                },
                "excluded_sensitive_columns": {
                  "type": "array",
                  "items": {
                    "type": "string"
                  }
                }
              },
              "additionalProperties": true
            },
            "cleanViewDdl": {
              "type": "string"
            },
            "dryRun": {
              "type": "object",
              "patternProperties": {
                "^.*$": {}
              }
            }
          },
          "additionalProperties": true
        },
        "caseVersion": {
          "type": "string",
          "pattern": "^sha256:[a-f0-9]{64}$"
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "ok",
        "error",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": false
        },
        "error": {
          "type": "object",
          "required": [
            "code",
            "message"
          ],
          "properties": {
            "code": {
              "enum": [
                "SCHEMA_INVALID",
                "SOURCE_HASH_DRIFT",
                "STALE_CASE_VERSION",
                "ILLEGAL_TRANSITION",
                "CONSERVATION_VIOLATED",
                "AMBIGUOUS_TIE",
                "RESTRICTED_BY_PLAYBOOK",
                "OUTBOUND_BLOCKED",
                "QUERY_REJECTED",
                "CAPABILITY_REQUIRED",
                "CHAIN_BROKEN"
              ]
            },
            "message": {
              "type": "string"
            },
            "detail": {}
          },
          "additionalProperties": false
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    }
  ]
}
```

## Command: verify

### 输入

```json
{
  "type": "object",
  "required": [
    "duckdbPath"
  ],
  "properties": {
    "duckdbPath": {
      "type": "string",
      "minLength": 1
    }
  },
  "additionalProperties": false
}
```

### 输出

```json
{
  "anyOf": [
    {
      "type": "object",
      "required": [
        "ok",
        "data",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": true
        },
        "data": {
          "type": "object",
          "required": [
            "valid"
          ],
          "properties": {
            "valid": {
              "type": "boolean"
            }
          },
          "additionalProperties": false
        },
        "caseVersion": {
          "type": "string",
          "pattern": "^sha256:[a-f0-9]{64}$"
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "ok",
        "error",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": false
        },
        "error": {
          "type": "object",
          "required": [
            "code",
            "message"
          ],
          "properties": {
            "code": {
              "enum": [
                "SCHEMA_INVALID",
                "SOURCE_HASH_DRIFT",
                "STALE_CASE_VERSION",
                "ILLEGAL_TRANSITION",
                "CONSERVATION_VIOLATED",
                "AMBIGUOUS_TIE",
                "RESTRICTED_BY_PLAYBOOK",
                "OUTBOUND_BLOCKED",
                "QUERY_REJECTED",
                "CAPABILITY_REQUIRED",
                "CHAIN_BROKEN"
              ]
            },
            "message": {
              "type": "string"
            },
            "detail": {}
          },
          "additionalProperties": false
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    }
  ]
}
```

## Command: query

### 输入

```json
{
  "type": "object",
  "required": [
    "sql"
  ],
  "properties": {
    "sql": {
      "type": "string",
      "minLength": 1
    },
    "limit": {
      "type": "integer",
      "minimum": 1,
      "maximum": 50
    }
  },
  "additionalProperties": false
}
```

### 输出

```json
{
  "anyOf": [
    {
      "type": "object",
      "required": [
        "ok",
        "data",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": true
        },
        "data": {
          "type": "object",
          "required": [
            "columns",
            "rows",
            "returned_rows",
            "truncated",
            "data_gate_meta",
            "metering_receipt"
          ],
          "properties": {
            "columns": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "rows": {
              "type": "array",
              "items": {
                "type": "object",
                "patternProperties": {
                  "^.*$": {}
                }
              }
            },
            "returned_rows": {
              "type": "integer",
              "minimum": 0
            },
            "truncated": {
              "type": "boolean"
            },
            "data_gate_meta": {
              "type": "object",
              "required": [
                "source_sha256",
                "clean_row_count",
                "quarantined_conflict_rows",
                "excluded_sensitive_columns"
              ],
              "properties": {
                "source_sha256": {
                  "type": "string",
                  "pattern": "^[a-f0-9]{64}$"
                },
                "clean_row_count": {
                  "type": "integer",
                  "minimum": 0
                },
                "quarantined_conflict_rows": {
                  "type": "integer",
                  "minimum": 0
                },
                "excluded_sensitive_columns": {
                  "type": "array",
                  "items": {
                    "type": "string"
                  }
                }
              },
              "additionalProperties": true
            },
            "metering_receipt": {
              "type": "object",
              "required": [
                "call_id",
                "tool_name",
                "rows_scanned",
                "rows_returned"
              ],
              "properties": {
                "call_id": {
                  "type": "string"
                },
                "tool_name": {
                  "type": "string"
                },
                "rows_scanned": {
                  "type": "number"
                },
                "rows_returned": {
                  "type": "number"
                }
              },
              "additionalProperties": true
            }
          },
          "additionalProperties": false
        },
        "caseVersion": {
          "type": "string",
          "pattern": "^sha256:[a-f0-9]{64}$"
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "ok",
        "error",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": false
        },
        "error": {
          "type": "object",
          "required": [
            "code",
            "message"
          ],
          "properties": {
            "code": {
              "enum": [
                "SCHEMA_INVALID",
                "SOURCE_HASH_DRIFT",
                "STALE_CASE_VERSION",
                "ILLEGAL_TRANSITION",
                "CONSERVATION_VIOLATED",
                "AMBIGUOUS_TIE",
                "RESTRICTED_BY_PLAYBOOK",
                "OUTBOUND_BLOCKED",
                "QUERY_REJECTED",
                "CAPABILITY_REQUIRED",
                "CHAIN_BROKEN"
              ]
            },
            "message": {
              "type": "string"
            },
            "detail": {}
          },
          "additionalProperties": false
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    }
  ]
}
```

## Command: get_case_evidence

### 输入

```json
{
  "type": "object",
  "properties": {
    "caseId": {
      "type": "string",
      "minLength": 1
    }
  },
  "additionalProperties": false
}
```

### 输出

```json
{
  "anyOf": [
    {
      "type": "object",
      "required": [
        "ok",
        "data",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": true
        },
        "data": {
          "type": "object",
          "required": [
            "allowed_views",
            "clean_view_columns",
            "clean_view_ddl",
            "data_gate_meta",
            "metering_receipt"
          ],
          "properties": {
            "allowed_views": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "clean_view_columns": {
              "type": "array",
              "items": {
                "type": "object",
                "patternProperties": {
                  "^.*$": {}
                }
              }
            },
            "clean_view_ddl": {
              "type": "string"
            },
            "data_gate_meta": {
              "type": "object",
              "required": [
                "source_sha256",
                "clean_row_count",
                "quarantined_conflict_rows",
                "excluded_sensitive_columns"
              ],
              "properties": {
                "source_sha256": {
                  "type": "string",
                  "pattern": "^[a-f0-9]{64}$"
                },
                "clean_row_count": {
                  "type": "integer",
                  "minimum": 0
                },
                "quarantined_conflict_rows": {
                  "type": "integer",
                  "minimum": 0
                },
                "excluded_sensitive_columns": {
                  "type": "array",
                  "items": {
                    "type": "string"
                  }
                }
              },
              "additionalProperties": true
            },
            "metering_receipt": {
              "type": "object",
              "required": [
                "call_id",
                "tool_name",
                "rows_scanned",
                "rows_returned"
              ],
              "properties": {
                "call_id": {
                  "type": "string"
                },
                "tool_name": {
                  "type": "string"
                },
                "rows_scanned": {
                  "type": "number"
                },
                "rows_returned": {
                  "type": "number"
                }
              },
              "additionalProperties": true
            }
          },
          "additionalProperties": false
        },
        "caseVersion": {
          "type": "string",
          "pattern": "^sha256:[a-f0-9]{64}$"
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "ok",
        "error",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": false
        },
        "error": {
          "type": "object",
          "required": [
            "code",
            "message"
          ],
          "properties": {
            "code": {
              "enum": [
                "SCHEMA_INVALID",
                "SOURCE_HASH_DRIFT",
                "STALE_CASE_VERSION",
                "ILLEGAL_TRANSITION",
                "CONSERVATION_VIOLATED",
                "AMBIGUOUS_TIE",
                "RESTRICTED_BY_PLAYBOOK",
                "OUTBOUND_BLOCKED",
                "QUERY_REJECTED",
                "CAPABILITY_REQUIRED",
                "CHAIN_BROKEN"
              ]
            },
            "message": {
              "type": "string"
            },
            "detail": {}
          },
          "additionalProperties": false
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    }
  ]
}
```

## Command: list_quarantine_summary

### 输入

```json
{
  "type": "object",
  "properties": {
    "limit": {
      "type": "integer",
      "minimum": 1,
      "maximum": 50
    }
  },
  "additionalProperties": false
}
```

### 输出

```json
{
  "anyOf": [
    {
      "type": "object",
      "required": [
        "ok",
        "data",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": true
        },
        "data": {
          "type": "object",
          "required": [
            "total_quarantined_rows",
            "by_finding",
            "sample_quarantined_records",
            "data_gate_meta",
            "metering_receipt"
          ],
          "properties": {
            "total_quarantined_rows": {
              "type": "integer",
              "minimum": 0
            },
            "by_finding": {
              "type": "array",
              "items": {
                "type": "object",
                "patternProperties": {
                  "^.*$": {}
                }
              }
            },
            "sample_quarantined_records": {
              "type": "array",
              "items": {
                "type": "object",
                "patternProperties": {
                  "^.*$": {}
                }
              }
            },
            "data_gate_meta": {
              "type": "object",
              "required": [
                "source_sha256",
                "clean_row_count",
                "quarantined_conflict_rows",
                "excluded_sensitive_columns"
              ],
              "properties": {
                "source_sha256": {
                  "type": "string",
                  "pattern": "^[a-f0-9]{64}$"
                },
                "clean_row_count": {
                  "type": "integer",
                  "minimum": 0
                },
                "quarantined_conflict_rows": {
                  "type": "integer",
                  "minimum": 0
                },
                "excluded_sensitive_columns": {
                  "type": "array",
                  "items": {
                    "type": "string"
                  }
                }
              },
              "additionalProperties": true
            },
            "metering_receipt": {
              "type": "object",
              "required": [
                "call_id",
                "tool_name",
                "rows_scanned",
                "rows_returned"
              ],
              "properties": {
                "call_id": {
                  "type": "string"
                },
                "tool_name": {
                  "type": "string"
                },
                "rows_scanned": {
                  "type": "number"
                },
                "rows_returned": {
                  "type": "number"
                }
              },
              "additionalProperties": true
            }
          },
          "additionalProperties": false
        },
        "caseVersion": {
          "type": "string",
          "pattern": "^sha256:[a-f0-9]{64}$"
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "ok",
        "error",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": false
        },
        "error": {
          "type": "object",
          "required": [
            "code",
            "message"
          ],
          "properties": {
            "code": {
              "enum": [
                "SCHEMA_INVALID",
                "SOURCE_HASH_DRIFT",
                "STALE_CASE_VERSION",
                "ILLEGAL_TRANSITION",
                "CONSERVATION_VIOLATED",
                "AMBIGUOUS_TIE",
                "RESTRICTED_BY_PLAYBOOK",
                "OUTBOUND_BLOCKED",
                "QUERY_REJECTED",
                "CAPABILITY_REQUIRED",
                "CHAIN_BROKEN"
              ]
            },
            "message": {
              "type": "string"
            },
            "detail": {}
          },
          "additionalProperties": false
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    }
  ]
}
```

## Command: get_metering_summary

### 输入

```json
{
  "type": "object",
  "properties": {
    "limit": {
      "type": "integer",
      "minimum": 1,
      "maximum": 50
    }
  },
  "additionalProperties": false
}
```

### 输出

```json
{
  "anyOf": [
    {
      "type": "object",
      "required": [
        "ok",
        "data",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": true
        },
        "data": {
          "type": "object",
          "required": [
            "metering_summary",
            "data_gate_meta"
          ],
          "properties": {
            "metering_summary": {
              "type": "object",
              "patternProperties": {
                "^.*$": {}
              }
            },
            "data_gate_meta": {
              "type": "object",
              "required": [
                "source_sha256",
                "clean_row_count",
                "quarantined_conflict_rows",
                "excluded_sensitive_columns"
              ],
              "properties": {
                "source_sha256": {
                  "type": "string",
                  "pattern": "^[a-f0-9]{64}$"
                },
                "clean_row_count": {
                  "type": "integer",
                  "minimum": 0
                },
                "quarantined_conflict_rows": {
                  "type": "integer",
                  "minimum": 0
                },
                "excluded_sensitive_columns": {
                  "type": "array",
                  "items": {
                    "type": "string"
                  }
                }
              },
              "additionalProperties": true
            }
          },
          "additionalProperties": false
        },
        "caseVersion": {
          "type": "string",
          "pattern": "^sha256:[a-f0-9]{64}$"
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "ok",
        "error",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": false
        },
        "error": {
          "type": "object",
          "required": [
            "code",
            "message"
          ],
          "properties": {
            "code": {
              "enum": [
                "SCHEMA_INVALID",
                "SOURCE_HASH_DRIFT",
                "STALE_CASE_VERSION",
                "ILLEGAL_TRANSITION",
                "CONSERVATION_VIOLATED",
                "AMBIGUOUS_TIE",
                "RESTRICTED_BY_PLAYBOOK",
                "OUTBOUND_BLOCKED",
                "QUERY_REJECTED",
                "CAPABILITY_REQUIRED",
                "CHAIN_BROKEN"
              ]
            },
            "message": {
              "type": "string"
            },
            "detail": {}
          },
          "additionalProperties": false
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    }
  ]
}
```

## Command: submit_finding

### 输入

```json
{
  "type": "object",
  "required": [
    "selector",
    "rootCause"
  ],
  "properties": {
    "selector": {
      "type": "object",
      "required": [
        "sql"
      ],
      "properties": {
        "sql": {
          "type": "string",
          "minLength": 1
        }
      },
      "additionalProperties": false
    },
    "rootCause": {
      "type": "string",
      "minLength": 1
    }
  },
  "additionalProperties": false
}
```

### 输出

```json
{
  "anyOf": [
    {
      "type": "object",
      "required": [
        "ok",
        "data",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": true
        },
        "data": {
          "type": "object",
          "required": [
            "findingId",
            "affectedCount"
          ],
          "properties": {
            "findingId": {
              "type": "string"
            },
            "affectedCount": {
              "type": "integer",
              "minimum": 0
            }
          },
          "additionalProperties": false
        },
        "caseVersion": {
          "type": "string",
          "pattern": "^sha256:[a-f0-9]{64}$"
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    },
    {
      "type": "object",
      "required": [
        "ok",
        "error",
        "audit"
      ],
      "properties": {
        "ok": {
          "type": "boolean",
          "const": false
        },
        "error": {
          "type": "object",
          "required": [
            "code",
            "message"
          ],
          "properties": {
            "code": {
              "enum": [
                "SCHEMA_INVALID",
                "SOURCE_HASH_DRIFT",
                "STALE_CASE_VERSION",
                "ILLEGAL_TRANSITION",
                "CONSERVATION_VIOLATED",
                "AMBIGUOUS_TIE",
                "RESTRICTED_BY_PLAYBOOK",
                "OUTBOUND_BLOCKED",
                "QUERY_REJECTED",
                "CAPABILITY_REQUIRED",
                "CHAIN_BROKEN"
              ]
            },
            "message": {
              "type": "string"
            },
            "detail": {}
          },
          "additionalProperties": false
        },
        "audit": {
          "type": "object",
          "required": [
            "seq",
            "entryHash"
          ],
          "properties": {
            "seq": {
              "type": "integer",
              "minimum": 1
            },
            "entryHash": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    }
  ]
}
```

## 状态迁移白名单

```json
{
  "DETECTED": [
    "TRIALED",
    "STALE"
  ],
  "TRIALED": [
    "AUTO_APPROVED",
    "AWAITING_HUMAN",
    "STALE"
  ],
  "AWAITING_HUMAN": [
    "APPROVED",
    "QUARANTINED",
    "REJECTED",
    "STALE"
  ],
  "REJECTED": [
    "RULE_DRAFTED",
    "ARCHIVED",
    "STALE"
  ],
  "RULE_DRAFTED": [
    "ARCHIVED",
    "STALE"
  ],
  "AUTO_APPROVED": [
    "COMPILED",
    "STALE"
  ],
  "APPROVED": [
    "COMPILED",
    "STALE"
  ],
  "QUARANTINED": [
    "COMPILED",
    "STALE"
  ],
  "ARCHIVED": [],
  "COMPILED": [],
  "STALE": []
}
```
