export async function resolve(specifier, context, nextResolve) {
  if (specifier === './chat-events.ts' && context.parentURL?.endsWith('/runtime/chat-sync-writer.ts')) {
    return { url: new URL('./old-chat-events.ts', import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
