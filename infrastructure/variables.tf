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

# --- Network (#1241): every CIDR range is configurable per environment. -----

variable "vpc_cidr" {
  description = "CIDR block for the bridge VPC."
  type        = string
  default     = "10.20.0.0/16"
}

variable "public_subnet_cidrs" {
  description = "CIDR blocks for the public subnets (load balancer / NAT egress path), one per AZ."
  type        = list(string)
  default     = ["10.20.0.0/24", "10.20.1.0/24"]
}

variable "private_subnet_cidrs" {
  description = "CIDR blocks for the private subnets (API tasks, database, cache), one per AZ."
  type        = list(string)
  default     = ["10.20.8.0/24", "10.20.9.0/24"]
}

variable "service_ingress_cidrs" {
  description = "CIDR blocks allowed to reach the API service port. Restrict this to the load balancer / CloudFront ranges in production."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "service_port" {
  description = "Port the bridge API listens on (must match the container's PORT)."
  type        = number
  default     = 3001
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
