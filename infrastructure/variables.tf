variable "aws_region" {
  description = "AWS region for all resources."
  type        = string
  default     = "us-east-1"
}

variable "environment" {
  description = "Deployment environment (e.g. dev, staging, production). Used to namespace resource identifiers and prevent state collisions across environments."
  type        = string
  default     = "production"
}

variable "db_username" {
  description = "Database administrator username"
  type        = string
  sensitive   = true
}

variable "db_password" {
  description = "Database administrator password"
  type        = string
  sensitive   = true
}

variable "db_instance_class" {
  description = "RDS instance class (e.g. db.t3.micro for dev, db.t3.medium for staging/production)"
  type        = string
  default     = "db.t3.micro"
}

variable "redis_node_type" {
  description = "ElastiCache node type (e.g. cache.t3.micro for dev, cache.t3.small for staging/production)"
  type        = string
  default     = "cache.t3.micro"
}

variable "redis_subnet_group_name" {
  description = "ElastiCache subnet group name for the Redis replication group"
  type        = string
}

variable "redis_security_group_id" {
  description = "VPC security group ID for Redis access"
  type        = string
}

variable "redis_auth_token" {
  description = "Redis AUTH token (transit encryption is enabled). ElastiCache requires 16-128 printable characters, excluding '/', '\"' and '@'."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.redis_auth_token) >= 16 && length(var.redis_auth_token) <= 128
    error_message = "redis_auth_token must be between 16 and 128 characters long."
  }

  validation {
    condition     = can(regex("^[!#-.0-?A-~]+$", var.redis_auth_token))
    error_message = "redis_auth_token may only contain printable ASCII characters other than space, '/', '\"' and '@'."
  }
}

variable "db_security_group_id" {
  description = "VPC security group ID for RDS database access"
  type        = string
}

variable "db_subnet_group_name" {
  description = "DB subnet group name for RDS"
  type        = string
}

variable "cdn_api_origin_domain" {
  description = "API origin domain for CDN distribution"
  type        = string
  sensitive   = true
}

variable "cdn_origin_verify_secret" {
  description = "Shared secret for CDN origin request verification"
  type        = string
  sensitive   = true
}

# ─── Load balancer (#1242) ───────────────────────────────────────────────────

variable "alb_enabled" {
  description = "Create the API Application Load Balancer. Requires vpc_id, vpc_cidr, public_subnet_ids and alb_certificate_arn."
  type        = bool
  default     = false
}

variable "vpc_id" {
  description = "VPC for the load balancer and its target group"
  type        = string
  default     = ""
}

variable "vpc_cidr" {
  description = "VPC CIDR the ALB may reach targets in"
  type        = string
  default     = "10.0.0.0/16"
}

variable "public_subnet_ids" {
  description = "Public subnets (two or more AZs) for the load balancer"
  type        = list(string)
  default     = []
}

variable "alb_certificate_arn" {
  description = "ACM certificate ARN for the HTTPS listener (same region as the ALB)"
  type        = string
  default     = ""
}

variable "alb_ingress_cidrs" {
  description = "CIDRs allowed to reach the load balancer on 80/443"
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "alb_health_check_path" {
  description = "Target group health check path; must return 200 when the task can serve traffic"
  type        = string
  default     = "/health"
}

variable "api_container_port" {
  description = "Port the API container listens on"
  type        = number
  default     = 3001
}

variable "alb_log_retention_days" {
  description = "Days to keep ALB access logs"
  type        = number
  default     = 90
}

# ─── Autoscaling (#1243) ─────────────────────────────────────────────────────

variable "api_service_name" {
  description = "ECS service name of the API; empty disables API autoscaling"
  type        = string
  default     = ""
}

variable "worker_service_name" {
  description = "ECS service name of the job worker; empty disables worker autoscaling"
  type        = string
  default     = ""
}

variable "api_capacity" {
  description = "API task count limits per environment (\"default\" applies to unlisted environments)"
  type        = map(object({ min = number, max = number }))
  default = {
    default    = { min = 1, max = 2 }
    dev        = { min = 1, max = 2 }
    staging    = { min = 1, max = 4 }
    production = { min = 2, max = 10 }
  }
}

variable "worker_capacity" {
  description = "Worker task count limits per environment (\"default\" applies to unlisted environments)"
  type        = map(object({ min = number, max = number }))
  default = {
    default    = { min = 1, max = 2 }
    dev        = { min = 1, max = 1 }
    staging    = { min = 1, max = 3 }
    production = { min = 1, max = 6 }
  }
}

variable "api_cpu_target" {
  description = "Target average CPU % for the API service"
  type        = number
  default     = 60
}

variable "api_requests_per_target" {
  description = "Target ALB requests per API task per minute"
  type        = number
  default     = 1000
}

variable "worker_cpu_target" {
  description = "Target average CPU % for the worker service"
  type        = number
  default     = 70
}
