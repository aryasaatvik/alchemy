export default {
  async fetch(request, env) {
    const { searchParams } = new URL(request.url);
    try {
      const method = searchParams.get("method") ?? "screenshot";
      const result = await env.RENDERER[method]({ url: searchParams.get("url") ?? "" });
      if (result.ok) {
        const { png, ...metrics } = result.value;
        if (!(png instanceof ArrayBuffer)) throw new TypeError("Expected an ArrayBuffer");
        return Response.json({ ok: true, value: { ...metrics, png: [...new Uint8Array(png)] } });
      }
      return Response.json(result);
    } catch (error) {
      return new Response(error.message, { status: 502 });
    }
  },
};
