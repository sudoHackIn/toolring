import { readFile } from "node:fs/promises";

// Local stand-in for a Jenkins client reading a job's API response.
export async function getJobInfo({ job }) {
  const info = JSON.parse(await readFile(new URL("./app.json", import.meta.url), "utf8"));
  if (info.fullName !== job) throw new Error(`Unknown fixture job "${job}".`);
  return info;
}

export function buildJob({ job, ...parameters }) {
  return { queued: false, job, parameters };
}

export const operationMetadata = {
  getJobInfo: {
    description: "Read the job's parameter definitions",
    params: [{ name: "job", type: "string", required: true }],
    example: { job: "mobile/app" },
  },
  buildJob: {
    description: "Preview the build for job (full name), passing its declared parameters as additional fields.",
  },
};
