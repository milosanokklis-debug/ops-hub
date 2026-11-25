export default {
  async fetch(): Promise<Response> {
    return new Response("not implemented", { status: 500 });
  },
} satisfies ExportedHandler<Env>;
