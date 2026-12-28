import { replyToInbound } from './outlook-reply.mjs';

// context comes from the authenticated gateway and email-turn state. The tool
// request has no source of authority over the actor, spoke or recipient list.
export function createMailReply({ resolveBinding, readInbound, graphForBinding, ledger }) {
  return async function mailReply(context, args) {
    if (
      context?.channel !== 'email' ||
      context.persona !== 'main' ||
      !context.tenant ||
      !context.actor ||
      !context.inboundId ||
      !context.conversationId
    ) {
      throw new Error('Verified main email turn required');
    }
    if (
      !args ||
      Object.keys(args).length !== 2 ||
      !Object.hasOwn(args, 'text') ||
      !Object.hasOwn(args, 'inboundId') ||
      args.inboundId !== context.inboundId
    ) {
      throw new Error('Invalid mail_reply arguments');
    }
    const binding = await resolveBinding(context.tenant);
    if (!binding?.enabled || binding.tenant !== context.tenant)
      throw new Error('Outlook channel is disabled');
    const inbound = await readInbound(context.tenant, binding.mailboxId, args.inboundId);
    if (
      !inbound ||
      !binding.tenantId ||
      inbound.tenantId !== binding.tenantId ||
      inbound.actor !== context.actor ||
      inbound.inboundId !== context.inboundId ||
      inbound.conversationId !== context.conversationId
    ) {
      throw new Error('Message does not belong to the verified turn');
    }
    return replyToInbound({
      ledger,
      graph: graphForBinding(binding),
      inbound,
      binding,
      actor: context.actor,
      text: args.text,
    });
  };
}
