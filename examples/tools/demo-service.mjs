import { z } from "zod";

export const connection = {
  schema: z.object({
    url: z.string().url(),
    tokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  }).strict(),
  connect({ url, tokenEnv }) {
    if (!process.env[tokenEnv]) throw new Error("Demo token is missing.");
    const endpoint = new URL(url).origin;
    return {
      status(service) {
        return { service, endpoint, status: "ready" };
      },
    };
  },
};

export function status({ service }, { connection }) {
  return connection.status(service);
}
