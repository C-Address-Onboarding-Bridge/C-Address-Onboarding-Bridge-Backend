# ---------------------------------------------------------------------------
# Network foundation (#1241): VPC, public/private subnets, and least-privilege
# security groups for the API service, PostgreSQL and Redis.
#
// Every CIDR range is a variable so environments can carve their own address
// space; the defaults describe one VPC with two public and two private subnets
// across two availability zones.
// ---------------------------------------------------------------------------

data "aws_availability_zones" "available" {
  state = "available"
}

resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = {
    Name        = "c-address-vpc-${var.environment}"
    Environment = var.environment
  }
}

# --- Public subnets: only the load balancer / NAT egress path lives here. ----

resource "aws_subnet" "public" {
  count = length(var.public_subnet_cidrs)

  vpc_id                  = aws_vpc.main.id
  cidr_block              = var.public_subnet_cidrs[count.index]
  availability_zone       = data.aws_availability_zones.available.names[count.index]
  map_public_ip_on_launch = true

  tags = {
    Name        = "c-address-public-${var.environment}-${count.index}"
    Environment = var.environment
    Tier        = "public"
  }
}

# --- Private subnets: the API tasks, database and cache live here and are ---
# --- not reachable from the internet.                                      ---

resource "aws_subnet" "private" {
  count = length(var.private_subnet_cidrs)

  vpc_id            = aws_vpc.main.id
  cidr_block        = var.private_subnet_cidrs[count.index]
  availability_zone = data.aws_availability_zones.available.names[count.index]

  tags = {
    Name        = "c-address-private-${var.environment}-${count.index}"
    Environment = var.environment
    Tier        = "private"
  }
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id

  tags = {
    Name        = "c-address-igw-${var.environment}"
    Environment = var.environment
  }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }

  tags = {
    Name        = "c-address-public-rt-${var.environment}"
    Environment = var.environment
  }
}

resource "aws_route_table_association" "public" {
  count = length(aws_subnet.public)

  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

# Single NAT gateway: private resources get outbound-only internet access
# (exchange APIs, Soroban RPC, package registries) without a public address.

resource "aws_eip" "nat" {
  domain = "vpc"

  tags = {
    Name        = "c-address-nat-eip-${var.environment}"
    Environment = var.environment
  }
}

resource "aws_nat_gateway" "main" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public[0].id

  tags = {
    Name        = "c-address-nat-${var.environment}"
    Environment = var.environment
  }

  depends_on = [aws_internet_gateway.main]
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.main.id
  }

  tags = {
    Name        = "c-address-private-rt-${var.environment}"
    Environment = var.environment
  }
}

resource "aws_route_table_association" "private" {
  count = length(aws_subnet.private)

  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private.id
}

# --- Subnet groups for RDS and ElastiCache: private subnets only. -----------

resource "aws_db_subnet_group" "main" {
  name       = "c-address-db-subnets-${var.environment}"
  subnet_ids = aws_subnet.private[*].id

  tags = {
    Name        = "c-address-db-subnets-${var.environment}"
    Environment = var.environment
  }
}

resource "aws_elasticache_subnet_group" "main" {
  name       = "c-address-redis-subnets-${var.environment}"
  subnet_ids = aws_subnet.private[*].id
}

# --- Security groups: least privilege. --------------------------------------
# service -> database/cache on their ports only; nothing else can reach them,
# and the database/cache security groups have no egress rules at all.

resource "aws_security_group" "service" {
  name_prefix = "c-address-service-${var.environment}-"
  description = "Egress for the bridge API tasks; ingress only for API traffic"
  vpc_id      = aws_vpc.main.id

  ingress {
    description = "HTTPS/API ingress from allowed CIDRs"
    from_port   = var.service_port
    to_port     = var.service_port
    protocol    = "tcp"
    cidr_blocks = var.service_ingress_cidrs
  }

  egress {
    description = "Outbound to exchange APIs and Soroban RPC via the NAT gateway"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name        = "c-address-service-sg-${var.environment}"
    Environment = var.environment
  }
}

resource "aws_security_group" "database" {
  name_prefix = "c-address-db-${var.environment}-"
  description = "PostgreSQL ingress from the bridge API service only"
  vpc_id      = aws_vpc.main.id

  ingress {
    description     = "PostgreSQL from the service security group"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.service.id]
  }

  # No egress rules: the database never initiates traffic.

  tags = {
    Name        = "c-address-db-sg-${var.environment}"
    Environment = var.environment
  }
}

resource "aws_security_group" "redis" {
  name_prefix = "c-address-redis-${var.environment}-"
  description = "Redis ingress from the bridge API service only"
  vpc_id      = aws_vpc.main.id

  ingress {
    description     = "Redis from the service security group"
    from_port       = 6379
    to_port         = 6379
    protocol        = "tcp"
    security_groups = [aws_security_group.service.id]
  }

  # No egress rules: the cache never initiates traffic.

  tags = {
    Name        = "c-address-redis-sg-${var.environment}"
    Environment = var.environment
  }
}
