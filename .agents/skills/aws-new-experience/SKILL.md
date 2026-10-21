---
name: aws-new-experience
description: Apply AWS new-experience project, Region, service-availability and billing constraints when configuring, investigating or operating AWS for this repository.
---

# AWS new-experience projects

Keep product decisions and current project facts in the existing architecture
handoff. Read its current learning checkpoint for the selected CLI profile,
resource Region and verified setup status; confirm the active local configuration
before an operation. Do not duplicate that state in agent instruction files.
Repository instructions and the owner's established tutoring preferences prevail;
the existing detailed-guidance selection replaces the upstream help-level prompt.

Use the available official AWS MCP tools and load the relevant AWS service skill
before service-specific work. Keep these experience-specific constraints alongside
that guidance. Tooling setup alone grants no permission to provision resources.

- Use **project** for the AWS account plus collaboration settings, **team member**
  for a human invited by email, and **selected Region** for the resource Region.
  Use **AWS Settings** for project management, billing, team members and spend
  limits; use the AWS Management Console for resources.
- Confirm the assigned Region in AWS Settings → View all projects → Overview →
  Additional Info → Region, or check `~/.aws/config` if confirmation is unavailable.
  All projects share the Region assigned from the user's contact address. Explicitly
  select it for Regional operations; an MCP endpoint's Region does not select it.
- Create Regional resources in that assigned Region. CloudFront global operations
  may use `us-east-1`; their Lambda/API Gateway origins still use the assigned
  Region. WAF and CloudWatch Logs dependencies of global resources may require
  `us-east-1`; inventory those two services there as well as in the selected Region.
- Do not select Lambda@Edge, CloudFormation StackSets, cross-Region replication,
  multi-Region KMS keys, or Route 53 geolocation, latency or failover routing for
  this experience. Rekognition, Textract, Personalize and App Runner have reduced
  availability in `eu-north-1`; verify current support before recommending them.
- AWS manages human-access IAM permissions and applies managed SCPs/RCPs. Avoid
  assigning human roles unless necessary; service-to-service policies still use
  IAM. Consult the [project policy documentation](https://docs.aws.amazon.com/accounts/latest/reference/scps-and-rcps-for-projects.html)
  for managed policy constraints.
- Establish whether the project uses the free or paid plan before proposing paid
  resources. If previously working operations suddenly return Access Denied, check
  spend-limit status in AWS Settings → Billing. Only project owners can change a
  spend limit. Billing setup, limits and invoices live in AWS Settings; budgets
  and cost optimization live in the Billing and Cost Management console.
- When a service is unavailable, check `freetier get-account-plan-state` and the
  [supported/unsupported service lists](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html).
  Advanced capabilities can change availability; do not enable them implicitly.
- After authorized resource creation, establish whether the owner wants to keep
  the resources or remove them to avoid continuing costs.

Adapted from the [AWS toolkit's new-experience rules](https://raw.githubusercontent.com/aws/agent-toolkit-for-aws/refs/heads/main/rules/aws-starter-rules.md).
The original setup source and verification history remain in the local setup
receipt folder linked from the handoff.
