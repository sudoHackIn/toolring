export function check({ args }) {
  return { action: args.key === "hidden" ? "deny" : "allow" };
}
