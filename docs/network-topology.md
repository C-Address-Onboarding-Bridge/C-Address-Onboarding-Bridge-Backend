# Network Topology

Terraform-defined networking for the bridge backend (`infrastructure/network.tf`).
Every CIDR range is a variable (`vpc_cidr`, `public_subnet_cidrs`,
`private_subnet_cidrs`, `service_ingress_cidrs`), so each environment can
carve its own address space.

```mermaid
flowchart TB
  Internet[Internet / CloudFront] --> IGW[Internet gateway]
  IGW --> PUB[Public subnets<br/>10.20.0.0/24, 10.20.1.0/24<br/>ALB + NAT gateway]
  PUB -- NAT --> PRIV[Private subnets<br/>10.20.8.0/24, 10.20.9.0/24]
  PRIV --> API[Bridge API tasks<br/>SG: service]
  API -- 5432/tcp from SG service only --> DB[(RDS PostgreSQL<br/>SG: database)]
  API -- 6379/tcp from SG service only --> REDIS[(ElastiCache Redis<br/>SG: redis)]
```

## Reachability rules

| Resource | Placement | Who may reach it |
|----------|-----------|------------------|
| Bridge API tasks | Private subnets | Ingress on `service_port` from `service_ingress_cidrs`; unrestricted egress via the NAT gateway (exchange APIs, Soroban RPC). |
| RDS PostgreSQL | Private subnets (`aws_db_subnet_group.main`) | Ingress on 5432/tcp **only** from the `service` security group; `publicly_accessible = false`; no egress rules. |
| ElastiCache Redis | Private subnets (`aws_elasticache_subnet_group.main`) | Ingress on 6379/tcp **only** from the `service` security group; transit encryption enabled; no egress rules. |

Both the database and the cache therefore live in private subnets with
security groups that admit traffic solely from the API service, and neither
resource has a route to or from the internet gateway.

## Variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `vpc_cidr` | `10.20.0.0/16` | CIDR block of the environment's VPC. |
| `public_subnet_cidrs` | `["10.20.0.0/24", "10.20.1.0/24"]` | Public subnet CIDRs, one per AZ. |
| `private_subnet_cidrs` | `["10.20.8.0/24", "10.20.9.0/24"]` | Private subnet CIDRs (service, DB, Redis), one per AZ. |
| `service_ingress_cidrs` | `["0.0.0.0/0"]` | CIDRs allowed to reach the API port; restrict to CloudFront/ALB ranges in production. |
| `service_port` | `3001` | Port the API listens on. |
