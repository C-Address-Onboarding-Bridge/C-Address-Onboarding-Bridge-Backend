# WAF rollout plan

The CloudFront distribution has a WAFv2 web ACL (`infrastructure/cdn/waf.tf`, #1244):

| Rule | Priority | What it catches |
| --- | --- | --- |
| `rate-limit-per-ip` | 1 | more than `waf_rate_limit` requests per IP in 5 minutes |
| `AWSManagedRulesAmazonIpReputationList` | 10 | known malicious IPs and bots |
| `AWSManagedRulesCommonRuleSet` | 20 | OWASP-style exploits (XSS, LFI, bad bots, oversize bodies) |
| `AWSManagedRulesKnownBadInputsRuleSet` | 30 | Log4Shell, Java deserialization, other known exploit payloads |
| `AWSManagedRulesSQLiRuleSet` | 40 | SQL injection |

## Variables per environment

`infrastructure/cdn/variables.tf` defines `waf_enabled`, `waf_mode`
(`count` or `block`), `waf_rate_limit` and `waf_log_retention_days`.
Per-environment values live in `infrastructure/cdn/env/<env>.tfvars`.

## Logging

All requests matched by any rule (and samples of the rest) go to the
CloudWatch log group `aws-waf-logs-c-address-bridge-cdn-<env>` in us-east-1.
`Authorization` and `X-API-Key` headers are redacted. Useful query (Logs
Insights):

```
fields @timestamp, httpRequest.clientIp, httpRequest.uri, terminatingRuleId, nonTerminatingMatchingRules.0.ruleId
| filter action = "COUNT" or ispresent(nonTerminatingMatchingRules.0.ruleId)
| stats count() by nonTerminatingMatchingRules.0.ruleId, httpRequest.uri
| sort count() desc
```

## Rollout

Every environment starts in **count** mode: rules record matches but never
block.

1. **Week 1, count everywhere.** Apply with `waf_mode = "count"`. Review the
   log query above daily. For each rule, check whether matches are real
   attacks or legitimate clients (SDK uploads tripping body-size rules,
   integrators hitting the rate limit).
2. **Tune.** For a noisy managed rule, add a `rule_action_override` for that
   rule name inside the group (keep the rest blocking), or raise
   `waf_rate_limit` for the environment.
3. **Week 2, block on staging.** Set `waf_mode = "block"` in
   `env/staging.tfvars`. Run the e2e and k6 suites against staging.
4. **Week 3, block on production.** Once staging shows no false positives
   for a week, set `waf_mode = "block"` in `env/production.tfvars`.

**Rollback:** set `waf_mode = "count"` (keeps logging) or `waf_enabled = false`
(detaches the ACL) and apply. CloudFront propagates in a few minutes.
