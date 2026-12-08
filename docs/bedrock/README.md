# Bring your own Amazon Bedrock

`rovara-bedrock-role.json` is the CloudFormation template that creates the IAM role Rovara assumes to call Amazon Bedrock in your own AWS account, on the models you chose. Rovara's hosted service pins its SHA-256 and checks the downloaded file against it before anything is deployed, so do not edit it.

## What the role allows

- Call (invoke) the models you chose, and only those. Any maker's text model on Amazon Bedrock can be chosen, not only Claude.
- Read-only model lists, so Rovara can show which models your AWS account can use and tell you plainly when one needs a step first. These are three read-only actions on all resources: `bedrock:ListFoundationModels`, `bedrock:ListInferenceProfiles` and `bedrock:GetFoundationModelAvailability`. They cannot call a model, change a setting or read your data.

## If your Rovara role was made before this list existed

Rovara keeps working with your existing role. It simply cannot list your account's models until the role has the three read-only actions above, and says "update your Rovara role" next to the Amazon Bedrock source. To update it, either run the set-up command shown in Settings, AI and spending again (it deploys the current template to the same stack), or add this one statement to the role's `InvokeChosenModelsOnly` policy by hand:

```json
{
  "Sid": "ListModelsReadOnly",
  "Effect": "Allow",
  "Action": ["bedrock:ListFoundationModels", "bedrock:ListInferenceProfiles", "bedrock:GetFoundationModelAvailability"],
  "Resource": "*"
}
```

## Opening a model that needs a first step

AWS removed the Model access page. A model from another maker is opened once in the Amazon Bedrock model catalog (it can take up to 15 minutes), by someone whose role may subscribe in AWS Marketplace. Rovara shows the model's own name and the step in plain words.
