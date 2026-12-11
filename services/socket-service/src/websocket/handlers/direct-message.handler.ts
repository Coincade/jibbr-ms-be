import {
  Socket,
  ConversationClientsMap,
  SendDirectMessageMessage,
  EditDirectMessageMessage,
  DeleteDirectMessageMessage,
  DirectMessageData,
} from '../types.js';
import {
  broadcastToConversation,
  validateConversationParticipation,
  getUserInfo,
  validateChannelMembership,
  isCollaborationDmMutationAllowed,
} from '../utils.js';
import {
  sendDirectMessageSchema,
  updateMessageSchema,
} from '../../validation/message.validations.js';
import { ZodError } from 'zod';
import { NotificationService } from '../../services/notification.service.js';
import {
  canUserSendAttachmentsToConversation,
  canUserForwardInTownhall,
  isTownhallChannelName,
} from '../../helper.js';
import { htmlToCleanText } from '../../libs/htmlToCleanText.js';
import { answerJibbrAiMention } from '../../services/jibbr-ai-mention.service.js';
import { attachmentShareRejection, fileSharePolicyForConversation } from '../../libs/workspace-file-policy.js';

/**
 * Handle send direct message event
 */
export const handleSendDirectMessage = async (
  socket: Socket,
  data: SendDirectMessageMessage,
  conversationClients: ConversationClientsMap,
  io: any
): Promise<void> => {
  try {
    if (!socket.data.user) {
      throw new Error('User not authenticated');
    }
    const userId = socket.data.user.id;

    // Validate input
    const payload = sendDirectMessageSchema.parse({
      content: data.content,
      conversationId: data.conversationId,
      clientMessageId: (data as any).clientMessageId,
      replyToId: data.replyToId,
      isThreadReply: data.isThreadReply,
      forwardedFromMessageId: data.forwardedFromMessageId,
      attachments: data.attachments,
    });

    // Validate conversation participation
    const isParticipant = await validateConversationParticipation(
      socket.data.user.id,
      data.conversationId
    );
    if (!isParticipant) {
      throw new Error('You are not a participant of this conversation');
    }

    const { default: prisma } = await import('../../config/database.js');

    // Idempotency: if the client retries the same message, return the previously created message.
    if (payload.clientMessageId) {
      const existing = await prisma.message.findFirst({
        where: {
          userId: socket.data.user.id,
          clientMessageId: payload.clientMessageId,
        },
        include: {
          user: { select: { id: true, name: true, image: true } },
          replyTo: {
            include: { user: { select: { id: true, name: true } } },
          },
          attachments: true,
          reactions: { include: { user: { select: { id: true, name: true } } } },
        },
      });

      if (existing && !existing.deletedAt) {
        socket.emit('message_sent', {
          id: existing.id,
          clientMessageId: payload.clientMessageId,
          content: existing.content,
          channelId: existing.channelId,
          conversationId: existing.conversationId,
          userId: existing.userId,
          createdAt: existing.createdAt.toISOString(),
          updatedAt: existing.updatedAt.toISOString(),
          replyToId: existing.replyToId,
          isThread: existing.isThread,
          user: {
            id: existing.user.id,
            name: existing.user.name ?? undefined,
            image: existing.user.image ?? undefined,
          },
          attachments: (existing.attachments || []).map((att: any) => ({
            id: att.id,
            filename: att.filename,
            originalName: att.originalName,
            mimeType: att.mimeType,
            size: att.size,
            url: att.url,
            createdAt: att.createdAt.toISOString(),
          })),
          reactions: (existing.reactions || []).map((r: any) => ({
            id: r.id,
            emoji: r.emoji,
            messageId: r.messageId,
            userId: r.userId,
            createdAt: r.createdAt.toISOString(),
            user: { id: r.user.id, name: r.user.name ?? undefined },
          })),
        });
        return;
      }
    }

    const dmMutationOk = await isCollaborationDmMutationAllowed(data.conversationId);
    if (!dmMutationOk) {
      throw new Error(
        'Collaboration is no longer active; messaging is disabled for this conversation.'
      );
    }

    if (data.attachments && data.attachments.length > 0) {
      const canSendAttachments = await canUserSendAttachmentsToConversation(
        data.conversationId,
        socket.data.user.id
      );
      if (!canSendAttachments) {
        throw new Error('File attachments are disabled for this conversation');
      }
      const sharePolicy = await fileSharePolicyForConversation(data.conversationId);
      const rejection = attachmentShareRejection(data.attachments, sharePolicy);
      if (rejection) throw new Error(rejection);
    }

    const userInfo = await getUserInfo(socket.data.user.id);
    if (!userInfo) {
      throw new Error('User not found');
    }

    // If replying, check if the original message exists and is not deleted
    if (payload.replyToId) {
      const originalMessage = await prisma.message.findUnique({
        where: { id: payload.replyToId },
      });
      if (!originalMessage || originalMessage.deletedAt) {
        throw new Error('Original message not found or has been deleted');
      }
    }

    // If forwarding, validate original message and ensure user has access (ForwardedMessage created after message create)
    if (payload.forwardedFromMessageId) {
      const originalMessage = await prisma.message.findUnique({
        where: { id: payload.forwardedFromMessageId },
        include: {
          channel: {
            select: {
              id: true,
              name: true,
              workspaceId: true,
            },
          },
        },
      });
      if (!originalMessage || originalMessage.deletedAt) {
        throw new Error('Original message not found or has been deleted');
      }
      if (originalMessage.channelId) {
        const canReadSource = await validateChannelMembership(
          socket.data.user.id,
          originalMessage.channelId
        );
        if (!canReadSource) {
          throw new Error('You do not have access to the original message');
        }
      } else if (originalMessage.conversationId) {
        const isSourceParticipant = await validateConversationParticipation(
          socket.data.user.id,
          originalMessage.conversationId
        );
        if (!isSourceParticipant) {
          throw new Error('You do not have access to the original message');
        }
      }

      if (isTownhallChannelName(originalMessage.channel?.name) && originalMessage.channel?.workspaceId) {
        const allowed = await canUserForwardInTownhall(
          originalMessage.channel.workspaceId,
          socket.data.user.id
        );
        if (!allowed) {
          throw new Error('Only admins and moderators can forward messages in #Townhall');
        }
      }
    }

    const contentForDb = htmlToCleanText(payload.content);
    const messageData: any = {
      content: contentForDb,
      conversationId: data.conversationId,
      userId: socket.data.user.id,
      replyToId: payload.replyToId,
      clientMessageId: payload.clientMessageId,
    };

    // OPTIMIZATION: Create message with minimal includes for faster DB write
    const messageInclude = {
      user: {
        select: {
          id: true,
          name: true,
          image: true,
        },
      },
      replyTo: {
        include: {
          user: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      },
    } as const;

    let message;
    try {
      message = await prisma.message.create({
        data: messageData,
        include: messageInclude,
      });
    } catch (createError: any) {
      if (createError?.code === 'P2002' && payload.clientMessageId) {
        const existing = await prisma.message.findFirst({
          where: {
            userId: socket.data.user.id,
            clientMessageId: payload.clientMessageId,
            deletedAt: null,
          },
          include: messageInclude,
        });
        if (existing) {
          socket.emit('message_sent', {
            id: existing.id,
            clientMessageId: payload.clientMessageId,
            channelId: existing.channelId,
            conversationId: existing.conversationId,
            createdAt: existing.createdAt.toISOString(),
          });
          return;
        }
      }
      throw createError;
    }

    // When this is a thread reply, mark parent message as thread so all clients show thread UI
    let parentMessageUpdated: { id: string; isThread: true } | undefined;
    if (payload.replyToId && payload.isThreadReply) {
      await prisma.message.update({
        where: { id: payload.replyToId },
        data: { isThread: true },
      });
      parentMessageUpdated = { id: payload.replyToId, isThread: true };
    }

    // When forwarding, create ForwardedMessage record so getForwardedMessages is accurate
    if (payload.forwardedFromMessageId) {
      await prisma.forwardedMessage.create({
        data: {
          originalMessageId: payload.forwardedFromMessageId,
          forwardedByUserId: socket.data.user.id,
          conversationId: data.conversationId,
        },
      });
      console.log('[handleSendDirectMessage] ForwardedMessage created:', { originalMessageId: payload.forwardedFromMessageId, conversationId: data.conversationId });
    }

    // OPTIMIZATION: Broadcast immediately with basic data (Slack-like speed)
    // Attachments will be added asynchronously
    const attachments = data.attachments || [];
    const broadcastMessage: DirectMessageData = {
      id: message.id,
      clientMessageId: payload.clientMessageId,
      content: message.content,
      conversationId: data.conversationId,
      userId: message.userId,
      createdAt: message.createdAt.toISOString(),
      updatedAt: message.updatedAt.toISOString(),
      replyToId: message.replyToId,
      user: {
        id: message.user.id,
        name: message.user.name ?? undefined, // Convert null to undefined
        image: message.user.image ?? undefined, // Convert null to undefined
      },
      attachments: attachments.map((att, idx) => ({
        id: `temp-${Date.now()}-${idx}`,
        filename: att.filename,
        originalName: att.originalName,
        mimeType: att.mimeType,
        size: att.size,
        url: att.url,
        createdAt: new Date().toISOString(), // Must be ISO string for AttachmentData type
      })),
      reactions: [],
    };

    // Broadcast immediately (fire and forget) - this is the key to Slack-like speed!
    // Use socket.to() to exclude sender and avoid duplicate messages
    socket.to(data.conversationId).emit('new_direct_message', {
      ...broadcastMessage,
      ...(parentMessageUpdated && { parentMessageUpdated }),
    });
    
    // Send confirmation to sender with actual message ID (to replace optimistic message)
    socket.emit('message_sent', {
      ...broadcastMessage,
      id: message.id, // Ensure we use the real message ID
      clientMessageId: payload.clientMessageId,
      ...(parentMessageUpdated && { parentMessageUpdated }),
    });

    void answerJibbrAiMention({
      io,
      askerId: socket.data.user.id,
      content: contentForDb,
      channelId: null,
      conversationId: data.conversationId,
      replyToId: payload.replyToId ?? null,
      isThreadReply: Boolean(payload.isThreadReply),
      attachments,
      sourceMessageId: message.id,
    });

    // OPTIMIZATION: Save attachments and process notifications asynchronously (don't block)
    (async () => {
      try {
        // Create attachments if provided
        if (attachments.length > 0) {
          const attachmentData = attachments.map((attachment) => ({
            filename: attachment.filename,
            originalName: attachment.originalName,
            mimeType: attachment.mimeType,
            size: attachment.size,
            url: attachment.url,
            messageId: message.id,
          }));

          await prisma.attachment.createMany({
            data: attachmentData,
          });

          // Update broadcast with real attachment IDs (optional - for consistency)
          const savedAttachments = await prisma.attachment.findMany({
            where: { messageId: message.id },
          });

          if (savedAttachments.length > 0) {
            io.to(data.conversationId).emit('direct_message_attachments_updated', {
              messageId: message.id,
              attachments: savedAttachments.map(att => ({
                id: att.id,
                filename: att.filename,
                originalName: att.originalName,
                mimeType: att.mimeType,
                size: att.size,
                url: att.url,
                createdAt: att.createdAt.toISOString(),
              })),
            });
          }
        }

        // Create notifications asynchronously
        await NotificationService.notifyNewDirectMessage(
          data.conversationId,
          message.id,
          userId,
          payload.content
        );
      } catch (error) {
        console.error('[DirectMessageHandler] Error in async processing:', error);
        // Don't throw - message already broadcast
      }
    })();
  } catch (error) {
    const rawClientMessageId = (data as { clientMessageId?: string })?.clientMessageId;
    const rawConversationId = data.conversationId ?? undefined;
    const errorPayload = {
      message: error instanceof ZodError ? 'Invalid message data' : error instanceof Error ? error.message : 'Failed to send direct message',
      ...(rawClientMessageId ? { clientMessageId: rawClientMessageId } : {}),
      ...(rawConversationId ? { conversationId: rawConversationId } : {}),
    };
    if (error instanceof ZodError) {
      socket.emit('error', errorPayload);
    } else {
      console.error('Error handling send direct message:', error);
      socket.emit('error', errorPayload);
    }
  }
};

/**
 * Handle edit direct message event
 */
export const handleEditDirectMessage = async (
  socket: Socket,
  data: EditDirectMessageMessage,
  conversationClients: ConversationClientsMap
): Promise<void> => {
  try {
    if (!socket.data.user) {
      throw new Error('User not authenticated');
    }

    // Validate input
    const payload = updateMessageSchema.parse({
      messageId: data.messageId,
      content: data.content,
      clientOpId: (data as any).clientOpId,
    });

    // Validate conversation participation
    const isParticipant = await validateConversationParticipation(
      socket.data.user.id,
      data.conversationId
    );
    if (!isParticipant) {
      throw new Error('You are not a participant of this conversation');
    }

    const dmEditOk = await isCollaborationDmMutationAllowed(data.conversationId);
    if (!dmEditOk) {
      throw new Error(
        'Collaboration is no longer active; messaging is disabled for this conversation.'
      );
    }

    // Update message in database
    const { default: prisma } = await import('../../config/database.js');
    const message = await prisma.message.findUnique({
      where: { id: data.messageId },
    });

    if (!message) {
      if (payload.clientOpId) {
        socket.emit('direct_message_edited_ack', {
          clientOpId: payload.clientOpId,
          messageId: data.messageId,
          conversationId: data.conversationId,
          noop: true,
        });
        return;
      }
      throw new Error('Message not found');
    }

    if (message.userId !== socket.data.user.id) {
      throw new Error('You can only edit your own messages');
    }

    if (message.conversationId !== data.conversationId) {
      throw new Error('Message does not belong to this conversation');
    }

    const contentForDb = htmlToCleanText(payload.content);
    await prisma.message.update({
      where: { id: data.messageId },
      data: { content: contentForDb },
    });

    socket.to(data.conversationId).emit('direct_message_edited', {
      messageId: data.messageId,
      content: contentForDb,
    });

    if (payload.clientOpId) {
      socket.emit('direct_message_edited_ack', {
        clientOpId: payload.clientOpId,
        messageId: data.messageId,
        conversationId: data.conversationId,
      });
    }
  } catch (error) {
    const messageText = error instanceof Error ? error.message.toLowerCase() : '';
    const prismaCode = (error as any)?.code;
    const isNotFound = prismaCode === 'P2025' || messageText.includes('message not found');
    if (isNotFound && (data as any).clientOpId) {
      socket.emit('direct_message_edited_ack', {
        clientOpId: (data as any).clientOpId,
        messageId: data.messageId,
        conversationId: data.conversationId,
        noop: true,
      });
      return;
    }
    if (error instanceof ZodError) {
      socket.emit('error', { message: 'Invalid message data' });
    } else {
      console.error('Error handling edit direct message:', error);
      socket.emit('error', {
        message:
          error instanceof Error
            ? error.message
            : 'Failed to edit direct message',
      });
    }
  }
};

/**
 * Handle delete direct message event (Soft Delete)
 */
export const handleDeleteDirectMessage = async (
  socket: Socket,
  data: DeleteDirectMessageMessage,
  conversationClients: ConversationClientsMap
): Promise<void> => {
  try {
    if (!socket.data.user) {
      throw new Error('User not authenticated');
    }
    const currentUserId = socket.data.user.id;

    // Validate conversation participation
    const isParticipant = await validateConversationParticipation(
      currentUserId,
      data.conversationId
    );
    if (!isParticipant) {
      throw new Error('You are not a participant of this conversation');
    }

    const dmDeleteOk = await isCollaborationDmMutationAllowed(data.conversationId);
    if (!dmDeleteOk) {
      throw new Error(
        'Collaboration is no longer active; messaging is disabled for this conversation.'
      );
    }

    // Soft delete message from database
    const { default: prisma } = await import('../../config/database.js');
    const message = await prisma.message.findUnique({
      where: { id: data.messageId },
    });

    if (!message) {
      if ((data as any).clientOpId) {
        socket.emit('direct_message_deleted_ack', {
          clientOpId: (data as any).clientOpId,
          messageId: data.messageId,
          conversationId: data.conversationId,
          noop: true,
        });
        return;
      }
      throw new Error('Message not found');
    }

    if (message.userId !== socket.data.user.id) {
      throw new Error('You can only delete your own messages');
    }

    if (message.conversationId !== data.conversationId) {
      throw new Error('Message does not belong to this conversation');
    }

    // Check if message is already deleted
    if (message.deletedAt) {
      if ((data as any).clientOpId) {
        socket.emit('direct_message_deleted_ack', {
          clientOpId: (data as any).clientOpId,
          messageId: data.messageId,
          conversationId: data.conversationId,
          noop: true,
        });
        return;
      }
      throw new Error('Message is already deleted');
    }

    // Soft delete by setting deletedAt timestamp (keep original content in DB)
    await prisma.message.update({
      where: { id: data.messageId },
      data: { deletedAt: new Date() },
    });

    // Broadcast to conversation using Socket.IO
    socket.to(data.conversationId).emit('direct_message_deleted', {
      messageId: data.messageId,
    });

    if ((data as any).clientOpId) {
      socket.emit('direct_message_deleted_ack', {
        clientOpId: (data as any).clientOpId,
        messageId: data.messageId,
        conversationId: data.conversationId,
      });
    }
  } catch (error) {
    const messageText = error instanceof Error ? error.message.toLowerCase() : '';
    const prismaCode = (error as any)?.code;
    const isIdempotentDelete = prismaCode === 'P2025' || messageText.includes('already deleted') || messageText.includes('message not found');
    if (isIdempotentDelete && (data as any).clientOpId) {
      socket.emit('direct_message_deleted_ack', {
        clientOpId: (data as any).clientOpId,
        messageId: data.messageId,
        conversationId: data.conversationId,
        noop: true,
      });
      return;
    }
    console.error('Error handling delete direct message:', error);
    socket.emit('error', {
      message:
        error instanceof Error
          ? error.message
          : 'Failed to delete direct message',
    });
  }
};

/**
 * Handle add reaction to direct message event
 */
export const handleAddDirectReaction = async (
  socket: Socket,
  data: any,
  conversationClients: ConversationClientsMap
): Promise<void> => {
  try {
    if (!socket.data.user) {
      throw new Error('User not authenticated');
    }
    const currentUserId = socket.data.user.id;

    // Validate conversation participation
    const isParticipant = await validateConversationParticipation(
      currentUserId,
      data.conversationId
    );
    if (!isParticipant) {
      throw new Error('You are not a participant of this conversation');
    }

    const dmReactOk = await isCollaborationDmMutationAllowed(data.conversationId);
    if (!dmReactOk) {
      throw new Error(
        'Collaboration is no longer active; messaging is disabled for this conversation.'
      );
    }

    // Add reaction to database
    const { default: prisma } = await import('../../config/database.js');
    const message = await prisma.message.findUnique({
      where: { id: data.messageId },
    });

    if (!message) {
      throw new Error('Message not found');
    }

    if (message.conversationId !== data.conversationId) {
      throw new Error('Message does not belong to this conversation');
    }

    const reaction = await prisma.reaction.create({
      data: {
        emoji: data.emoji,
        messageId: data.messageId,
        userId: currentUserId,
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    // Broadcast to conversation using Socket.IO
    socket.to(data.conversationId).emit('direct_reaction_added', {
      ...reaction,
      createdAt: reaction.createdAt.toISOString(),
    });

    if ((data as any).clientOpId) {
      socket.emit('direct_reaction_added_ack', {
        clientOpId: (data as any).clientOpId,
        messageId: reaction.messageId,
        emoji: reaction.emoji,
        userId: reaction.userId,
        reactionId: reaction.id,
        conversationId: data.conversationId,
      });
    }
  } catch (error) {
    const code = (error as any)?.code;
    if (code === 'P2002') {
      const currentUserId = socket.data.user?.id;
      if (!currentUserId) {
        console.error('Error handling add direct reaction:', error);
        socket.emit('error', {
          message:
            error instanceof Error ? error.message : 'Failed to add reaction',
        });
        return;
      }
      const { default: prisma } = await import('../../config/database.js');
      const existing = await prisma.reaction.findFirst({
        where: {
          messageId: data.messageId,
          userId: currentUserId,
          emoji: data.emoji,
        },
      });
      if (existing) {
        if ((data as any).clientOpId) {
          socket.emit('direct_reaction_added_ack', {
            clientOpId: (data as any).clientOpId,
            messageId: existing.messageId,
            emoji: existing.emoji,
            userId: existing.userId,
            reactionId: existing.id,
            conversationId: data.conversationId,
            noop: true,
          });
        }
        return;
      }
    }
    console.error('Error handling add direct reaction:', error);
    socket.emit('error', {
      message:
        error instanceof Error ? error.message : 'Failed to add reaction',
    });
  }
};

/**
 * Handle remove reaction from direct message event
 */
export const handleRemoveDirectReaction = async (
  socket: Socket,
  data: any,
  conversationClients: ConversationClientsMap
): Promise<void> => {
  try {
    if (!socket.data.user) {
      throw new Error('User not authenticated');
    }
    const currentUserId = socket.data.user.id;

    // Validate conversation participation
    const isParticipant = await validateConversationParticipation(
      currentUserId,
      data.conversationId
    );
    if (!isParticipant) {
      throw new Error('You are not a participant of this conversation');
    }

    const dmRemoveReactOk = await isCollaborationDmMutationAllowed(data.conversationId);
    if (!dmRemoveReactOk) {
      throw new Error(
        'Collaboration is no longer active; messaging is disabled for this conversation.'
      );
    }

    // Remove reaction from database
    const { default: prisma } = await import('../../config/database.js');
    const message = await prisma.message.findUnique({
      where: { id: data.messageId },
    });

    if (!message) {
      throw new Error('Message not found');
    }

    if (message.conversationId !== data.conversationId) {
      throw new Error('Message does not belong to this conversation');
    }

    await prisma.reaction.deleteMany({
      where: {
        messageId: data.messageId,
        userId: currentUserId,
        emoji: data.emoji,
      },
    });

    // Broadcast to conversation using Socket.IO
    socket.to(data.conversationId).emit('direct_reaction_removed', {
      messageId: data.messageId,
      emoji: data.emoji,
      userId: currentUserId,
    });

    if ((data as any).clientOpId) {
      socket.emit('direct_reaction_removed_ack', {
        clientOpId: (data as any).clientOpId,
        messageId: data.messageId,
        emoji: data.emoji,
        userId: currentUserId,
        conversationId: data.conversationId,
      });
    }
  } catch (error) {
    const code = (error as any)?.code;
    const msg = error instanceof Error ? error.message.toLowerCase() : '';
    const currentUserId = socket.data.user?.id;
    if ((code === 'P2025' || msg.includes('reaction not found')) && (data as any).clientOpId) {
      socket.emit('direct_reaction_removed_ack', {
        clientOpId: (data as any).clientOpId,
        messageId: data.messageId,
        emoji: data.emoji,
        userId: currentUserId || '',
        conversationId: data.conversationId,
        noop: true,
      });
      return;
    }
    console.error('Error handling remove direct reaction:', error);
    socket.emit('error', {
      message:
        error instanceof Error ? error.message : 'Failed to remove reaction',
    });
  }
};

function buildForwardedContent(sourceName: string, originalSenderName: string, originalContent: string): string {
  const cleanContent = (originalContent || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .trim();
  return `**Forwarded from ${sourceName} by @${originalSenderName}**\n\n${cleanContent}`;
}

/**
 * Handle forward message to direct conversation event (channel/DM → DM): creates new Message in target and emits it
 */
export const handleForwardDirectMessage = async (
  socket: Socket,
  data: any,
  conversationClients: ConversationClientsMap
): Promise<void> => {
  try {
    if (!socket.data.user) {
      throw new Error('User not authenticated');
    }

    const isTargetParticipant = await validateConversationParticipation(
      socket.data.user.id,
      data.targetConversationId
    );
    if (!isTargetParticipant) {
      throw new Error('You are not a participant of the target conversation');
    }

    const forwardTargetOk = await isCollaborationDmMutationAllowed(data.targetConversationId);
    if (!forwardTargetOk) {
      throw new Error(
        'Collaboration is no longer active; messaging is disabled for this conversation.'
      );
    }

    const { default: prisma } = await import('../../config/database.js');
    const originalMessage = await prisma.message.findUnique({
      where: { id: data.messageId },
      include: {
        channel: { select: { id: true, name: true, workspaceId: true } },
        user: { select: { id: true, name: true, image: true } },
        attachments: true,
      },
    });

    if (!originalMessage) {
      throw new Error('Original message not found');
    }
    if (originalMessage.deletedAt) {
      throw new Error('Cannot forward a deleted message');
    }

    if (originalMessage.channelId) {
      const canReadSource = await validateChannelMembership(
        socket.data.user.id,
        originalMessage.channelId
      );
      if (!canReadSource) {
        throw new Error('You are not a member of the source channel');
      }
    } else if (originalMessage.conversationId) {
      const isSourceParticipant = await validateConversationParticipation(
        socket.data.user.id,
        originalMessage.conversationId
      );
      if (!isSourceParticipant) {
        throw new Error('You are not a participant of the source conversation');
      }
    }

    if (isTownhallChannelName(originalMessage.channel?.name) && originalMessage.channel?.workspaceId) {
      const allowed = await canUserForwardInTownhall(
        originalMessage.channel.workspaceId,
        socket.data.user.id
      );
      if (!allowed) {
        throw new Error('Only admins and moderators can forward messages in #Townhall');
      }
    }

    const sourceName = originalMessage.channel?.name ?? 'Direct message';
    const forwardedContent = buildForwardedContent(
      sourceName,
      originalMessage.user.name ?? 'Unknown',
      originalMessage.content
    );
    const contentForDb = htmlToCleanText(forwardedContent);

    const newMessage = await prisma.message.create({
      data: {
        content: contentForDb,
        conversationId: data.targetConversationId,
        userId: socket.data.user.id,
      },
      include: {
        user: { select: { id: true, name: true, image: true } },
      },
    });

    if (originalMessage.attachments.length > 0) {
      await prisma.attachment.createMany({
        data: originalMessage.attachments.map((att) => ({
          filename: att.filename,
          originalName: att.originalName,
          mimeType: att.mimeType,
          size: att.size,
          url: att.url,
          messageId: newMessage.id,
        })),
      });
    }

    await prisma.forwardedMessage.create({
      data: {
        originalMessageId: data.messageId,
        forwardedByUserId: socket.data.user.id,
        conversationId: data.targetConversationId,
      },
    });

    const savedAttachments = await prisma.attachment.findMany({
      where: { messageId: newMessage.id },
    });

    const broadcastMessage: DirectMessageData = {
      id: newMessage.id,
      content: newMessage.content,
      conversationId: data.targetConversationId,
      userId: newMessage.userId,
      createdAt: newMessage.createdAt.toISOString(),
      updatedAt: newMessage.updatedAt.toISOString(),
      replyToId: newMessage.replyToId,
      user: {
        id: newMessage.user.id,
        name: newMessage.user.name ?? undefined,
        image: newMessage.user.image ?? undefined,
      },
      attachments: savedAttachments.map((att) => ({
        id: att.id,
        filename: att.filename,
        originalName: att.originalName,
        mimeType: att.mimeType,
        size: att.size,
        url: att.url,
        createdAt: att.createdAt.toISOString(),
      })),
      reactions: [],
    };

    socket.to(data.targetConversationId).emit('new_direct_message', broadcastMessage);
    socket.emit('message_sent', { ...broadcastMessage, id: newMessage.id });
  } catch (error) {
    console.error('Error handling forward direct message:', error);
    socket.emit('error', {
      message:
        error instanceof Error
          ? error.message
          : 'Failed to forward message to direct conversation',
    });
  }
};


