import { ciImage } from "./ci-images.js";

/**
 * DynamoDB Local 2.6.1, pinned by the digest of the multi-architecture index (.github/ci-images.json lists it, so the Mirror CI images workflow copies it to GHCR and CI pulls it from
 * there, not anonymously from Docker Hub). `DYNAMODB_LOCAL_IMAGE` is the ref to run: the local alias CI's pull step made, or the pinned ref itself anywhere else.
 */
export const DYNAMODB_LOCAL_PINNED = "docker.io/amazon/dynamodb-local:2.6.1@sha256:1856c05cc66a0e49dc1099e483ad2851477eeebe2135250ac11a1d1227db54b1";
export const DYNAMODB_LOCAL_IMAGE = ciImage("dynamodb-local", DYNAMODB_LOCAL_PINNED);
