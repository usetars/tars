/**
 * Tars's omp extension for an inference endpoint: registers a provider named tars-endpoint on the proxy, with the
 * model and limits Tars put in the launch's environment. Never holds the endpoint's key: the proxy token is the
 * value of TARS_ENDPOINT_TOKEN, which omp reads from the environment at request time.
 */
export default function tarsEndpoint(pi) {
  const model = process.env.TARS_ENDPOINT_MODEL;
  const baseUrl = process.env.TARS_ENDPOINT_BASE_URL;
  if (!model || !baseUrl) return;
  const contextWindow = Number(process.env.TARS_ENDPOINT_CONTEXT_WINDOW);
  const maxTokens = Number(process.env.TARS_ENDPOINT_MAX_OUTPUT);
  pi.registerProvider('tars-endpoint', {
    baseUrl,
    apiKey: 'TARS_ENDPOINT_TOKEN',
    api: 'openai-completions',
    models: [{
      id: model,
      name: 'Tars endpoint',
      reasoning: false,
      input: ['text'],
      contextWindow: Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 128000,
      maxTokens: Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 8192,
    }],
  });
}
