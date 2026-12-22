# CDN settings for staging. Step 2 of the WAF rollout switches this to block
# first (docs/security/waf-rollout.md).
environment            = "staging"
waf_enabled            = true
waf_mode               = "count"
waf_rate_limit         = 2000
waf_log_retention_days = 30
