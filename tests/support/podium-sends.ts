export const message = {
  location_uid: "11111111-1111-4111-8111-111111111111",
  channel_type: "phone", to: "+15555550100", body: "Please confirm the roof inspection.",
} as const;

/** Hold both opt-out reads after the early audit lookup, before either draft is consumed. */
export function podiumProvider() {
  let overlap = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const posts: string[] = [];
  const provider = {
    posts,
    arrivals: 0,
    loseResponse: false,
    overlap() { overlap = true; },
    fetch: (async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "POST") {
        posts.push(url.pathname);
        if (provider.loseResponse) throw new Error("Response lost");
        return Response.json({ data: { uid: "message-1" } });
      }
      if (overlap) {
        if (++provider.arrivals === 2) release();
        await gate;
      }
      const identifier = decodeURIComponent(url.pathname.split("/").pop()!);
      return Response.json({ data: { uid: "pc1", channels: [{ type: "phone", identifier }] } });
    }) as typeof fetch,
  };
  return provider;
}
