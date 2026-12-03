# Website infrastructure

The website has always been built by hand in the AWS console. This directory
describes it in CloudFormation instead, so that changes to it arrive as
reviewable diffs.

The bucket and the distribution were not created by this template: they were
already serving traffic when it was written, and were *adopted* into a stack by
the import procedure below, which brought them under management without
modifying them. The origin access control and the rewrite function are the only
resources the stack itself created.

If you are setting this up in a fresh account rather than working with the
existing one, skip the import and deploy the template normally; the import
section is there because this account's history requires it.

## What the stack covers

| Resource | Identifier |
| --- | --- |
| Content bucket | `ochami-web` (us-west-1) |
| Its public-read bucket policy | `PublicReadGetObject` |
| CloudFront distribution | `E291GL86ZMAEXB` |
| Origin access control | created by the stack |
| URL rewrite/redirect function | created by the stack |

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

## How the bucket is protected

CloudFront reaches the bucket's REST endpoint with a signed request through an
**origin access control**, and the bucket policy allows reads from the
CloudFront service principal only when `AWS:SourceArn` is this distribution.
No other distribution, in this account or any other, can use the bucket as an
origin, and nothing can read it anonymously. This is the same arrangement as
the package archive in `OpenCHAMI/distributor`.

Getting there meant replacing three things the S3 **website** endpoint used to
provide and the REST endpoint does not:

1. **Index documents.** The website endpoint resolved `/docs/` to
   `/docs/index.html`; the REST endpoint answers 403. CloudFront's
   `DefaultRootObject` only covers `/`, so without a replacement every page on
   a Hugo site except the home page would break.
2. **Redirect routing rules.** Four of them, `/github` and `/slack` among them,
   which are links shared in the wild.
3. **An error document.** `error.html`, served on 404.

The first two are now handled by `WebsiteRewriteFunction`, a CloudFront Function
on viewer-request. The third is handled by the distribution's custom error
responses, which map **both 403 and 404** to `/error.html` — 403 matters because
the origin access control grants `GetObject` and nothing else, so S3 reports a
key that does not exist as Access Denied rather than Not Found.

The function is the part most likely to break the site, since every request
passes through it. Its test cases run offline against the code as it appears in
the template:

```sh
node infrastructure/test-website-function.js
```

## Rolling out the origin access control

Do it in **two updates**, using the `LockDownBucket` parameter. One update
would take the website endpoint away while the distribution was still deploying
onto the new origin, which is a visible outage for as long as that takes
(usually five to ten minutes).

First update — move the origin, leaving the bucket publicly readable and the
website endpoint intact as a fallback:

```sh
aws cloudformation deploy \
  --stack-name openchami-website \
  --template-file infrastructure/website.yaml \
  --parameter-overrides LockDownBucket=false \
      CertificateArn=<certificate arn> WebAclArn=<web acl arn> \
  --region us-west-1
```

Then check the site, which is now being served through the new origin. Cover
one of each URL shape, because each exercises a different piece:

```sh
curl -sI https://openchami.org/            | head -1   # index at the root
curl -sI https://openchami.org/docs/       | head -1   # index in a directory
curl -sI https://openchami.org/docs        | head -1   # no trailing slash
curl -sI https://openchami.org/slack       | head -1   # 301, former rule
curl -sI https://openchami.org/no-such-page | head -1  # 404, not 403
```

Second update — close the bucket, once the above looks right:

```sh
aws cloudformation deploy \
  --stack-name openchami-website \
  --template-file infrastructure/website.yaml \
  --parameter-overrides LockDownBucket=true \
      CertificateArn=<certificate arn> WebAclArn=<web acl arn> \
  --region us-west-1
```

This drops the public-read statement, switches on all four public-access blocks
and removes the website configuration. Confirm the bucket is no longer readable
directly, which should now fail:

```sh
curl -sI https://ochami-web.s3.us-west-1.amazonaws.com/index.html | head -1
```

## Rolling back

While `LockDownBucket` is false the change is reversible by redeploying the
previous template revision: the website endpoint is still serving and the public
policy is still in place, so pointing the origin back at it restores the old
path. After the second update it is no longer reversible that way, because the
website configuration has been removed — recovering means setting
`LockDownBucket=false` and redeploying, then restoring the website
configuration, which the first revision of this template records in full.

## How this interacts with `hugo deploy`

Still not at all, in either stage. `hugo deploy` writes objects through the S3
API with the deploy user's credentials and then issues a CloudFront
invalidation. Public-access blocks do not affect authenticated IAM access, and
the CloudFront bucket policy is not a public policy — it names a service
principal and constrains it with `SourceArn` — so `BlockPublicPolicy` does not
reject it.
