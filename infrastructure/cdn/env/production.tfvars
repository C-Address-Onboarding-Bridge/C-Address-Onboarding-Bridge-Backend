# CDN settings for production. Switch waf_mode to "block" only after staging
# has run in block mode for a week (docs/security/waf-rollout.md).
environment            = "production"
waf_enabled            = true
waf_mode               = "count"
waf_rate_limit         = 2000
waf_log_retention_days = 90
