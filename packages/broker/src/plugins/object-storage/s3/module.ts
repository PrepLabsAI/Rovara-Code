// The ready-made module a plug-in config names for S3 objects: `"module": "@agentx/broker/plugins/object-storage-s3"`.
import { s3PresignGet } from "@rovara/aws-adapters/s3";
import { s3ObjectStoragePlugin } from "./plugin.js";

export const plugin = s3ObjectStoragePlugin({ presign: s3PresignGet });
export default plugin;
