# Website infrastructure

The website has always been built by hand in the AWS console. This directory
describes it in CloudFormation instead, so that changes to it arrive as
reviewable diffs.

`website.yaml` does not create anything. Every resource in it already exists and
is serving traffic right now; the template is written to match that live state
exactly, and the procedure below *adopts* those resources into a stack without
modifying them.

## What the stack covers

| Resource | Identifier |
| --- | --- |
| Content bucket | `ochami-web` (us-west-1) |
| Its public-read bucket policy | `PublicReadGetObject` |
| CloudFront distribution | `E291GL86ZMAEXB` |

Deliberately **outside** the stack:

- **DNS.** Eight hostnames across four hosted zones (`openchami.org`,
  `openchami.dev`, `ochami.org`, `ochami.dev`), each with an alias `A` and an
  alias `AAAA` record pointing at the distribution. CloudFormation's import
  support does not list `AWS::Route53::RecordSet`, so these stay as they are.
- **The ACM certificate**, for the same reason. It lives in us-east-1 because
  that is the only region CloudFront accepts a certificate from, and it is
  passed in as the `CertificateArn` parameter.
- **The WAFv2 web ACL** already attached to the distribution. It is passed in
  as `WebAclArn` so that adopting the distribution does not detach it.

The stack must be created in **us-west-1**. S3 buckets are regional and a stack
can only manage resources in its own region, so the bucket's region decides it.
The distribution is global and is happy in any region's stack.

## Adopting the existing resources

Read the two ARNs the template needs out of the live distribution:

```sh
aws cloudfront get-distribution-config --id E291GL86ZMAEXB \
  --query 'DistributionConfig.[ViewerCertificate.ACMCertificateArn,WebACLId]' \
  --output text
```

Create the import change set. Nothing has changed at this point — a change set
is only a plan:

```sh
aws cloudformation create-change-set \
  --stack-name openchami-website \
  --change-set-name adopt-existing \
  --change-set-type IMPORT \
  --template-body file://infrastructure/website.yaml \
  --resources-to-import file://infrastructure/website-import.json \
  --parameters ParameterKey=CertificateArn,ParameterValue=<certificate arn> \
               ParameterKey=WebAclArn,ParameterValue=<web acl arn> \
  --region us-west-1
```

Read it before executing it. Every resource should show an `Import` action and
nothing else:

```sh
aws cloudformation describe-change-set \
  --stack-name openchami-website --change-set-name adopt-existing \
  --region us-west-1 \
  --query 'Changes[].ResourceChange.[Action,LogicalResourceId]' \
  --output text
```

Then execute it:

```sh
aws cloudformation execute-change-set \
  --stack-name openchami-website --change-set-name adopt-existing \
  --region us-west-1
aws cloudformation wait stack-import-complete \
  --stack-name openchami-website --region us-west-1
```

## Confirming the template matches reality

This is the step that matters. An import succeeds even when the template
disagrees with the live resource, and the disagreement then shows up as drift —
which the *next* stack update would silently "correct", changing production to
match a template nobody checked. So detect drift immediately:

```sh
ID=$(aws cloudformation detect-stack-drift --stack-name openchami-website \
  --region us-west-1 --query StackDriftDetectionId --output text)
aws cloudformation describe-stack-drift-detection-status \
  --stack-drift-detection-id "$ID" --region us-west-1 \
  --query '[DetectionStatus,StackDriftStatus]' --output text
aws cloudformation describe-stack-resource-drifts \
  --stack-name openchami-website --region us-west-1 \
  --query 'StackResourceDrifts[?StackResourceDriftStatus!=`IN_SYNC`]'
```

The goal is `IN_SYNC`. Anything else means **this template is wrong and should
be corrected to match the live resource**, not the other way round.

One gap to be aware of: CloudFormation does not support drift detection for
`AWS::S3::BucketPolicy`, so the bucket policy cannot be verified this way. It
was transcribed from the live policy by hand.

## How this interacts with `hugo deploy`

It does not. The `S3_Deploy_Hugo.yml` workflow runs
`hugo deploy --invalidateCDN=true`, which writes objects through the S3 API and
then issues a CloudFront invalidation. Neither touches the bucket or
distribution *configuration*, so deploys are unaffected by the adoption and
need no changes.

## Why the bucket is public

The distribution's origin is the bucket's S3 **website** endpoint
(`ochami-web.s3-website-us-west-1.amazonaws.com`), not its REST endpoint. A
website endpoint can only serve anonymous requests, which is why the bucket
carries a `PublicReadGetObject` policy and has all four public-access blocks
switched off. It is also why the CloudFront-to-origin leg is plain HTTP: website
endpoints do not offer HTTPS.

That differs from how the package archive is hosted (see
`OpenCHAMI/distributor`, `infrastructure/packages-archive.yaml`), where
CloudFront reaches a private bucket through an origin access control.

The website cannot simply be switched to the same pattern, because the website
endpoint supplies three behaviours the REST endpoint does not:

1. **Index documents for subdirectories.** The website endpoint turns a request
   for `/docs/` into `/docs/index.html`. The REST endpoint returns 403.
   CloudFront's `DefaultRootObject` only covers `/`, so on a Hugo site this
   would break every page except the home page.
2. **Redirect routing rules.** Four of them, including `/github` and `/slack`,
   which are shared links. The REST endpoint has no equivalent.
3. **An error document.** `error.html`, served on 404.

Moving to an origin access control therefore means reimplementing all three in
CloudFront — a CloudFront Function for the rewrites and redirects, and a custom
error response for the 404 page. That change is deliberately kept separate from
this adoption so it can be reviewed on its own.
