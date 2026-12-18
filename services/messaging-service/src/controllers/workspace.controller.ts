import { formatError } from "../helper.js";

import { Request, Response } from "express";
import prisma from "../config/database.js";
import generateCode from "../helpers/generateCode.js";
import { getEmailDomain } from "../helpers/domainUtils.js";
import { createWorkspaceSchema, joinWorkspaceSchema, joinWorkspaceByCodeSchema } from "../validation/workspace.validations.js";
import { ZodError } from "zod";
import { publishWorkspaceAccessChanged, publishWorkspaceEvent } from "../services/streams-publisher.service.js";
import { canAccessWorkspaceResource } from "../helpers/collaborationAccess.js";
import { enqueueMembershipOutboxEvent } from "../services/membership-outbox.service.js";
import { cleanupUserLeavingWorkspace } from "../helpers/collaborationRevokeCleanup.js";
import { getDiscoverySearchWorkspaceIds } from "../services/search.service.js";

const toWorkspaceSlug = (name: string): string => {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || "workspace";
};

const buildUniqueWorkspaceSlug = async (workspaceName: string): Promise<string> => {
  const baseSlug = toWorkspaceSlug(workspaceName);

  const directMatch = await prisma.workspace.findFirst({
    where: { slug: baseSlug },
    select: { id: true },
  });
  if (!directMatch) return baseSlug;

  let suffix = 2;
  while (suffix <= 1000) {
    const candidate = `${baseSlug}-${suffix}`;
    const taken = await prisma.workspace.findFirst({
      where: { slug: candidate },
      select: { id: true },
    });
    if (!taken) return candidate;
    suffix += 1;
  }

  return `${baseSlug}-${Date.now().toString(36)}`;
};


export const createWorkspace = async (req: Request, res: Response) => {
  try {
    const joinCode = generateCode();
    const user = req.user;

    const body = req.body;
    const payload = createWorkspaceSchema.parse(body);

    if (!user) {
      return res.status(422).json({ message: "User not found" });
    }

    // Domain check: only one workspace per domain
    const userDomain = getEmailDomain(user.email);
    if (userDomain) {
      const existingForDomain = await prisma.workspace.findFirst({
        where: {
          isActive: true,
          deletedAt: null,
          user: {
            email: {
              endsWith: `@${userDomain}`,
              mode: "insensitive",
            },
          },
        },
      });
      if (existingForDomain) {
        return res.status(400).json({
          message: "A workspace already exists for your organization. Please join using the join code.",
        });
      }
    }

    const workspaceSlug = await buildUniqueWorkspaceSlug(payload.name);
    const workspace = await prisma.workspace.create({
      data: {
        name: payload.name,
        slug: workspaceSlug,
        joinCode: joinCode,
        userId: user.id,
      },
    });

    publishWorkspaceEvent('workspace.created', workspace).catch((err) =>
      console.error('[Streams] Failed to publish workspace.created event:', err)
    );

    await prisma.member.create({
      data: {
        userId: user.id,
        workspaceId: workspace.id,
        role: "ADMIN",
      },
    });

    // Create General channel (PUBLIC)
    const generalChannel = await prisma.channel.create({
      data: {
        name: "General",
        workspaceId: workspace.id,
        type: "PUBLIC",
        channelAdminId: user.id,
      },
    });

    // Create TownHall channel (ANNOUNCEMENT)
    const townHallChannel = await prisma.channel.create({
      data: {
        name: "TownHall",
        workspaceId: workspace.id,
        type: "ANNOUNCEMENT",
        channelAdminId: user.id,
      },
    });

    // Add workspace creator to both channels + enqueue membership events atomically.
    await prisma.$transaction(async (tx) => {
      await tx.channelMember.createMany({
        data: [
          {
            userId: user.id,
            channelId: generalChannel.id,
          },
          {
            userId: user.id,
            channelId: townHallChannel.id,
          },
        ],
      });
      await enqueueMembershipOutboxEvent(tx, "membership.channel.updated", {
        userId: user.id,
        channelId: generalChannel.id,
        action: "add",
      });
      await enqueueMembershipOutboxEvent(tx, "membership.channel.updated", {
        userId: user.id,
        channelId: townHallChannel.id,
        action: "add",
      });
    });

    return res.status(201).json({
      message: "Workspace created successfully",
      data: {
        workspaceId: workspace.id,
        joinCode: joinCode,
      },
    });
  } catch (error) {
    if (error instanceof ZodError) {
      const errors = formatError(error);
      return res.status(422).json({ message: "Invalid data", errors });
    }
    return res.status(500).json({ message: "Internal server error" });
  }
};


export const getAllWorkspaces = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(422).json({ message: "User not found" });
    }
    const workspaces = await prisma.workspace.findMany({
      where: {
        isActive: true,
        deletedAt: null,
      },
    });
    return res.status(200).json({
      message: "Workspaces fetched successfully",
      data: workspaces,
    });
  } catch (error) {
    if (error instanceof ZodError) {
      const errors = formatError(error);
      return res.status(422).json({ message: "Invalid data", errors });
    }
    return res.status(500).json({ message: "Internal server error" });
  }
};


export const getWorkspace = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(422).json({ message: "User not found" });
    }
    const workspace = await prisma.workspace.findFirst({
      where: {
        id: req.params.id,
        isActive: true,
        deletedAt: null,
      },
    });
    return res.status(200).json({
      message: "Workspace fetched successfully",
      data: workspace,
    });
  } catch (error) {
    if (error instanceof ZodError) {
      const errors = formatError(error);
      return res.status(422).json({ message: "Invalid data", errors });
    }
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const getAllWorkspacesForUser = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(422).json({ message: "User not found" });
    }

    const userDomain = getEmailDomain(user.email);

    const ownedOrMemberWorkspaces = await prisma.workspace.findMany({
      where: {
        isActive: true,
        deletedAt: null,
        OR: [
          { userId: user.id },
          {
            members: {
              some: {
                userId: user.id,
                isActive: true,
              },
            },
          },
        ],
      },
      include: {
        user: { select: { email: true } },
        members: { where: { userId: user.id }, select: { userId: true } },
      },
    });

    let domainWorkspaceForJoin: (typeof ownedOrMemberWorkspaces)[number] | null = null;
    if (userDomain) {
      const wsForDomain = await prisma.workspace.findFirst({
        where: {
          isActive: true,
          deletedAt: null,
          user: {
            email: {
              endsWith: `@${userDomain}`,
              mode: "insensitive",
            },
          },
        },
        include: {
          user: { select: { email: true } },
          members: { where: { userId: user.id }, select: { userId: true } },
        },
      });
      if (wsForDomain && wsForDomain.members.length === 0) {
        domainWorkspaceForJoin = wsForDomain;
      }
    }

    // canCreate: true if no workspace exists for the domain yet (first user), OR if the current user
    // owns a workspace in the domain (first user who created — they can create more workspaces).
    const workspaceExistsInDomain = userDomain
      ? await prisma.workspace.findFirst({
          where: {
            isActive: true,
            deletedAt: null,
            user: {
              email: {
                endsWith: `@${userDomain}`,
                mode: "insensitive",
              },
            },
          },
        })
      : null;
    const userOwnsWorkspaceInDomain =
      userDomain &&
      ownedOrMemberWorkspaces.some(
        (ws) => ws.userId === user.id && getEmailDomain(ws.user?.email ?? "") === userDomain
      );
    const canCreate = userDomain
      ? !workspaceExistsInDomain || !!userOwnsWorkspaceInDomain
      : false;

    const workspacesMap = new Map(
      ownedOrMemberWorkspaces.map((ws) => [
        ws.id,
        {
          ...ws,
          canEnter: true,
          canJoin: false,
          joinCode: ws.joinCode,
        },
      ])
    );

    if (domainWorkspaceForJoin && !workspacesMap.has(domainWorkspaceForJoin.id)) {
      const { joinCode: _jc, ...rest } = domainWorkspaceForJoin;
      workspacesMap.set(domainWorkspaceForJoin.id, {
        ...rest,
        canEnter: false,
        canJoin: true,
      } as (typeof ownedOrMemberWorkspaces)[number] & { canEnter: boolean; canJoin: boolean });
    }

    const workspaces = Array.from(workspacesMap.values()).map(
      ({ members, user: owner, joinCode, canEnter, canJoin, ...ws }) => ({
        ...ws,
        canEnter,
        canJoin,
        ...(canEnter && joinCode ? { joinCode } : {}),
      })
    );

    return res.status(200).json({
      message: "Workspaces fetched successfully",
      data: { workspaces, canCreate },
    });
  } catch (error) {
    if (error instanceof ZodError) {
      const errors = formatError(error);
      return res.status(422).json({ message: "Invalid data", errors });
    }
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const getWorkspaceMembers = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(422).json({ message: "User not found" });
    }
    const workspace = await prisma.workspace.findUnique({
      where: {
        id: req.params.id,
        isActive: true,
      },
    });
    if (!workspace) {
      return res.status(422).json({ message: "Workspace not found" });
    }

    const canAccess = await canAccessWorkspaceResource(user.id, workspace.id, "workspace");
    if (!canAccess) {
      return res.status(403).json({ message: "You don't have access to this workspace" });
    }
    const includeInactive = req.query?.includeInactive === "1" || req.query?.includeInactive === "true";
    let canSeeInactive = false;
    if (includeInactive) {
      const caller = await prisma.member.findFirst({
        where: {
          userId: user.id,
          workspaceId: workspace.id,
          isActive: true,
        },
      });
      canSeeInactive = workspace.userId === user.id || caller?.role === "ADMIN";
    }
    const members = await prisma.member.findMany({
      where: {
        workspaceId: workspace.id,
        ...(canSeeInactive ? {} : { isActive: true }),
      },
      include: {
        user: {
          select: {
            name: true,
            image: true,
            email: true
          }
        }
      }
    });
    return res.status(200).json({
      message: "Members fetched successfully",
      data: members.map((member) => ({
        ...member,
        isOwner: Boolean(workspace.userId) && member.userId === workspace.userId,
      })),
    });
  } catch (error) {
    if (error instanceof ZodError) {
      const errors = formatError(error);
      return res.status(422).json({ message: "Invalid data", errors });
    }
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const joinWorkspace = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(422).json({ message: "User not found" });
    }

    const body = req.body;
    const payload = joinWorkspaceSchema.parse(body);

    const workspace = await prisma.workspace.findUnique({
      where: {
        id: req.params.id,
        isActive: true,
        joinCode: payload.joinCode,
      },
    });
    if (!workspace) {
      return res.status(422).json({ message: "Workspace not found" });
    }

    const blocked = await inactiveMembershipResponse(res, user.id, workspace.id);
    if (blocked) return blocked;
    
    const { member } = await prisma.$transaction(async (tx) => {
      const createdMember = await tx.member.create({
        data: {
          userId: user.id,
          workspaceId: workspace.id,
          role: "MEMBER",
        },
      });

      const defaultChannels = await tx.channel.findMany({
        where: {
          workspaceId: workspace.id,
          name: {
            in: ["General", "TownHall"]
          }
        }
      });

      if (defaultChannels.length > 0) {
        await tx.channelMember.createMany({
          data: defaultChannels.map(channel => ({
            userId: user.id,
            channelId: channel.id,
          })),
          skipDuplicates: true,
        });
        for (const channel of defaultChannels) {
          await enqueueMembershipOutboxEvent(tx, "membership.channel.updated", {
            userId: user.id,
            channelId: channel.id,
            action: "add",
          });
        }
      }
      return { member: createdMember };
    });

    return res.status(200).json({ message: "Joined workspace successfully", data: member });
  } catch (error) {
    if (error instanceof ZodError) {  
      const errors = formatError(error);
      return res.status(422).json({ message: "Invalid data", errors });
    }
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const joinWorkspaceByCode = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(422).json({ message: "User not found" });
    }

    const payload = joinWorkspaceByCodeSchema.parse(req.body);
    const userDomain = getEmailDomain(user.email);
    if (!userDomain) {
      return res.status(400).json({ message: "Invalid email format" });
    }

    const workspace = await prisma.workspace.findFirst({
      where: {
        isActive: true,
        deletedAt: null,
        joinCode: payload.joinCode,
        user: {
          email: {
            endsWith: `@${userDomain}`,
            mode: "insensitive",
          },
        },
      },
      include: {
        user: { select: { email: true } },
      },
    });

    if (!workspace) {
      return res.status(404).json({ message: "Workspace not found. Check the join code and ensure you belong to the same organization." });
    }

    const blocked = await inactiveMembershipResponse(res, user.id, workspace.id);
    if (blocked) return blocked;

    await prisma.$transaction(async (tx) => {
      await tx.member.create({
        data: {
          userId: user.id,
          workspaceId: workspace.id,
          role: "MEMBER",
        },
      });

      const defaultChannels = await tx.channel.findMany({
        where: {
          workspaceId: workspace.id,
          name: { in: ["General", "TownHall"] },
        },
      });

      if (defaultChannels.length > 0) {
        await tx.channelMember.createMany({
          data: defaultChannels.map((channel) => ({
            userId: user.id,
            channelId: channel.id,
          })),
          skipDuplicates: true,
        });
        for (const channel of defaultChannels) {
          await enqueueMembershipOutboxEvent(tx, "membership.channel.updated", {
            userId: user.id,
            channelId: channel.id,
            action: "add",
          });
        }
      }
    });

    return res.status(200).json({
      message: "Joined workspace successfully",
      data: { workspaceId: workspace.id },
    });
  } catch (error) {
    if (error instanceof ZodError) {
      const errors = formatError(error);
      return res.status(422).json({ message: "Invalid data", errors });
    }
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const leaveWorkspace = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(422).json({ message: "User not found" });
    }
    const workspace = await prisma.workspace.findUnique({
      where: {
        id: req.params.id,
        isActive: true,
      },
    });
    if (!workspace) {
      return res.status(422).json({ message: "Workspace not found" });
    }
    const member = await prisma.member.findFirst({
      where: {
        userId: user.id,
        workspaceId: workspace.id,
      },
    });
    if (!member) {
      return res.status(422).json({ message: "Member not found" });
    }
    await prisma.$transaction(async (tx) => {
      await tx.member.update({
        where: {
          id: member.id,
        },
        data: {
          isActive: false,
        },
      });
      await cleanupUserLeavingWorkspace(tx, user.id, workspace.id);
    });
    return res.status(200).json({ message: "Left workspace successfully" });
  } catch (error) {
    if (error instanceof ZodError) {
      const errors = formatError(error);
      return res.status(422).json({ message: "Invalid data", errors });
    }
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const updateWorkspace = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(422).json({ message: "User not found" });
    }

    const workspaceId = req.params.id;
    const { name, fileAttachmentsEnabled, image, fileUploadMaxMb, allowedFileTypes } = req.body;

    if (!name) {
      return res.status(400).json({ message: "Name is required" });
    }

    const wk = await prisma.workspace.findUnique({
      where: {
        id: workspaceId,
        isActive: true,
      },
    }); 
    if (!wk) {
      return res.status(422).json({ message: "Workspace not found" });
    }

    // Check if user is admin of this workspace
    const member = await prisma.member.findFirst({
      where: {
        userId: user.id,
        workspaceId: workspaceId,
        isActive: true
      }
    });

    const isWorkspaceCreator = wk.userId === user.id;
    const isAdmin = member?.role === "ADMIN";

    if (!isWorkspaceCreator && !isAdmin) {
      return res.status(403).json({ message: "You don't have permission to update this workspace" });
    }

    // Prepare update data
    const updateData: any = { name };
    
    // Only allow fileAttachmentsEnabled to be updated by admins
    if (fileAttachmentsEnabled !== undefined && (isWorkspaceCreator || isAdmin)) {
      updateData.fileAttachmentsEnabled = fileAttachmentsEnabled;
    }
    if (image !== undefined && (isWorkspaceCreator || isAdmin)) {
      updateData.image = image;
    }

    const attachmentsWillBeOn =
      fileAttachmentsEnabled === true ||
      (fileAttachmentsEnabled === undefined && wk.fileAttachmentsEnabled !== false);
    if (attachmentsWillBeOn && (isWorkspaceCreator || isAdmin)) {
      if (fileUploadMaxMb !== undefined) {
        const maxMb = Number(fileUploadMaxMb);
        if (![2, 5, 10, 20].includes(maxMb)) {
          return res.status(400).json({ message: 'Upload size must be 2MB, 5MB, 10MB, or 20MB' });
        }
        updateData.fileUploadMaxMb = maxMb;
      }
      if (allowedFileTypes !== undefined) {
        if (!Array.isArray(allowedFileTypes) || allowedFileTypes.some((type) => typeof type !== 'string')) {
          return res.status(400).json({ message: 'Choose which file types can be shared' });
        }
        const allowed = ['images', 'pdf', 'word', 'spreadsheets', 'presentations', 'video', 'other'];
        updateData.allowedFileTypes = allowed.filter((type) => allowedFileTypes.includes(type));
      }
    }

    const workspace = await prisma.workspace.update({
      where: {
        id: wk.id,
      },
      data: updateData,
    });

    publishWorkspaceEvent('workspace.updated', workspace).catch((err) =>
      console.error('[Streams] Failed to publish workspace.updated event:', err)
    );

    return res.status(200).json({
      message: "Workspace updated successfully",
      data: workspace,
    });
  } catch (error) {
    if (error instanceof ZodError) {
      const errors = formatError(error);
      return res.status(422).json({ message: "Invalid data", errors });
    }
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const softDeleteWorkspace = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(422).json({ message: "User not found" });
    }

    const workspaceId = req.params.id;

    const workspace = await prisma.workspace.findFirst({
      where: {
        id: workspaceId,
        isActive: true,
        deletedAt: null
      },
    }); 
    if (!workspace) {
      return res.status(422).json({ message: "Workspace not found" });
    }

    // Check if user is the workspace creator or has admin role
    const member = await prisma.member.findFirst({
      where: {
        userId: user.id,
        workspaceId: workspaceId,
        isActive: true
      }
    });

    const isWorkspaceCreator = workspace.userId === user.id;
    const isAdmin = member?.role === "ADMIN";

    if (!isWorkspaceCreator && !isAdmin) {
      return res.status(403).json({ message: "You don't have permission to delete this workspace" });
    }

    // Soft delete the workspace by setting deletedAt timestamp
    const deletedWorkspace = await prisma.workspace.update({
      where: {
        id: workspaceId,
      },
      data: {
        deletedAt: new Date()
      },
    });   

    publishWorkspaceEvent('workspace.deleted', deletedWorkspace).catch((err) =>
      console.error('[Streams] Failed to publish workspace.deleted event:', err)
    );

    return res.status(200).json({ 
      message: "Workspace soft deleted successfully. All data is preserved." 
    });
  } catch (error) {
    if (error instanceof ZodError) {
      const errors = formatError(error);
      return res.status(422).json({ message: "Invalid data", errors });
    }
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const hardDeleteWorkspace = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(422).json({ message: "User not found" });
    }

    const workspaceId = req.params.id;
    const deletePass = req.body.DELETE_PASS;

    // Check if DELETE_PASS is provided and matches environment variable
    if (!deletePass || deletePass !== process.env.DELETE_PASS) {
      return res.status(403).json({ message: "Invalid delete password" });
    }

    const workspace = await prisma.workspace.findFirst({
      where: {
        id: workspaceId,
        isActive: true,
        deletedAt: null
      },
    }); 
    if (!workspace) {
      return res.status(422).json({ message: "Workspace not found" });
    }

    // Messages in this workspace (channels + DMs). Reused for dependent deletes.
    const messageInWorkspace = {
      OR: [
        { channel: { workspaceId: workspaceId } },
        { conversation: { workspaceId: workspaceId } },
      ],
    };

    // Hard delete everything related to the workspace (order respects FK constraints)

    // 1–2. Reactions & attachments on workspace messages
    await prisma.reaction.deleteMany({
      where: { message: messageInWorkspace },
    });
    await prisma.attachment.deleteMany({
      where: { message: messageInWorkspace },
    });

    // 3. Forwarded rows in this workspace OR pointing at originals in this workspace
    //    (originalMessageId is RESTRICT — forwards can live in other channels/DMs)
    await prisma.forwardedMessage.deleteMany({
      where: {
        OR: [
          { channel: { workspaceId: workspaceId } },
          { conversation: { workspaceId: workspaceId } },
          { originalMessage: messageInWorkspace },
        ],
      },
    });

    // 4. All workspace channel + conversation messages
    await prisma.message.deleteMany({
      where: messageInWorkspace,
    });

    // 5–6. Channels
    await prisma.channelMember.deleteMany({
      where: {
        channel: {
          workspaceId: workspaceId
        }
      }
    });
    await prisma.channel.deleteMany({
      where: {
        workspaceId: workspaceId
      }
    });

    // 7. Workspace DMs
    await prisma.conversationReadStatus.deleteMany({
      where: { conversation: { workspaceId: workspaceId } },
    });
    await prisma.conversationParticipant.deleteMany({
      where: { conversation: { workspaceId: workspaceId } },
    });
    await prisma.conversation.deleteMany({
      where: { workspaceId: workspaceId },
    });

    // 8–9. Members and workspace (UserRecent rows cascade on workspace)
    await prisma.member.deleteMany({
      where: {
        workspaceId: workspaceId
      }
    });
    await prisma.workspace.delete({
      where: {
        id: workspaceId
      }
    });

    return res.status(200).json({ 
      message: "Workspace and all associated data permanently deleted successfully" 
    });
  } catch (error) {
    if (error instanceof ZodError) {
      const errors = formatError(error);
      return res.status(422).json({ message: "Invalid data", errors });
    }
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const getPublicChannels = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(422).json({ message: "User not found" });
    }

    const workspaceId = req.params.id;

    // Check if workspace exists and is active
    const workspace = await prisma.workspace.findFirst({
      where: {
        id: workspaceId,
        isActive: true,
        deletedAt: null,
      },
    });

    if (!workspace) {
      return res.status(422).json({ message: "Workspace not found" });
    }

    // Check if user is a member of this workspace, or may list public channels via
    // federation / network discovery (same policy as global search).
    const member = await prisma.member.findFirst({
      where: {
        userId: user.id,
        workspaceId: workspaceId,
        isActive: true,
      },
    });

    if (!member) {
      const myMemberships = await prisma.member.findMany({
        where: { userId: user.id, isActive: true },
        select: { workspaceId: true },
      });
      const myWorkspaceIds = myMemberships.map((m) => m.workspaceId);
      const discoveryWorkspaceIds = await getDiscoverySearchWorkspaceIds(myWorkspaceIds);
      if (!discoveryWorkspaceIds.includes(workspaceId)) {
        return res.status(403).json({ message: "You don't have access to this workspace" });
      }
    }

    // Members: all public channels. Discovery-only viewers: public channels that are part of
    // federation (shared) — never list workspace-local defaults (e.g. General) for partner/org peers.
    const publicChannels = await prisma.channel.findMany({
      where: {
        workspaceId: workspaceId,
        type: "PUBLIC",
        deletedAt: null,
        isBridgeChannel: false,
        ...(member
          ? {}
          : {
              OR: [{ collaborationId: { not: null } }, { groupId: { not: null } }],
            }),
      },
      select: {
        id: true,
        name: true,
        type: true,
        image: true,
        createdAt: true,
        updatedAt: true,
        _count: {
          select: {
            members: true,
            messages: true,
          },
        },
      },
      orderBy: {
        createdAt: 'asc',
      },
    });

    return res.status(200).json({
      message: "Public channels fetched successfully",
      data: publicChannels,
    });
  } catch (error) {
    if (error instanceof ZodError) {
      const errors = formatError(error);
      return res.status(422).json({ message: "Invalid data", errors });
    }
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const updateMemberRole = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(422).json({ message: "User not found" });
    }

    const workspaceId = req.params.id;
    const memberId = req.params.memberId;
    const { role } = req.body;

    // Validate role
    if (!role || !["ADMIN", "MODERATOR", "MEMBER"].includes(role)) {
      return res.status(400).json({ 
        message: "Invalid role. Role must be ADMIN, MODERATOR, or MEMBER" 
      });
    }

    // Check if workspace exists and is active
    const workspace = await prisma.workspace.findFirst({
      where: {
        id: workspaceId,
        isActive: true,
        deletedAt: null,
      },
    });

    if (!workspace) {
      return res.status(422).json({ message: "Workspace not found" });
    }

    // Check if the requesting user is admin of this workspace
    const requestingMember = await prisma.member.findFirst({
      where: {
        userId: user.id,
        workspaceId: workspaceId,
        isActive: true
      }
    });

    const isWorkspaceCreator = workspace.userId === user.id;
    const isAdmin = requestingMember?.role === "ADMIN";

    if (!isWorkspaceCreator && !isAdmin) {
      return res.status(403).json({ 
        message: "Only workspace admins can update member roles" 
      });
    }

    // Check if the target member exists in this workspace
    const targetMember = await prisma.member.findFirst({
      where: {
        id: memberId,
        workspaceId: workspaceId,
        isActive: true
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true
          }
        }
      }
    });

    if (!targetMember) {
      return res.status(422).json({ 
        message: "Member not found in this workspace" 
      });
    }

    // Prevent workspace creator from changing their own role
    if (targetMember.userId === workspace.userId) {
      return res.status(400).json({ 
        message: "Cannot change the role of the workspace creator" 
      });
    }

    // Prevent users from changing their own role
    if (targetMember.userId === user.id) {
      return res.status(400).json({ 
        message: "Cannot change your own role" 
      });
    }

    // Update the member's role
    const updatedMember = await prisma.member.update({
      where: {
        id: memberId,
      },
      data: {
        role: role as "ADMIN" | "MODERATOR" | "MEMBER",
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true
          }
        }
      }
    });

    return res.status(200).json({
      message: `Member role updated to ${role} successfully`,
      data: {
        memberId: updatedMember.id,
        userId: updatedMember.userId,
        userName: updatedMember.user.name,
        userEmail: updatedMember.user.email,
        role: updatedMember.role,
        workspaceId: updatedMember.workspaceId
      },
    });
  } catch (error) {
    if (error instanceof ZodError) {
      const errors = formatError(error);
      return res.status(422).json({ message: "Invalid data", errors });
    }
    return res.status(500).json({ message: "Internal server error" });
  }
};

async function inactiveMembershipResponse(res: Response, userId: string, workspaceId: string) {
  const activeMember = await prisma.member.findFirst({
    where: { userId, workspaceId, isActive: true },
  });
  if (activeMember) {
    return res.status(422).json({ message: "You are already a member of this workspace" });
  }
  const inactiveMember = await prisma.member.findFirst({
    where: { userId, workspaceId, isActive: false },
  });
  if (inactiveMember) {
    return res.status(403).json({ message: "An admin has to restore your access to this workspace." });
  }
  return null;
}

async function restoreDefaultChannels(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  userId: string,
  workspaceId: string,
) {
  const defaultChannels = await tx.channel.findMany({
    where: {
      workspaceId,
      deletedAt: null,
      name: { in: ["General", "TownHall"] },
    },
  });
  for (const channel of defaultChannels) {
    const existing = await tx.channelMember.findFirst({
      where: { channelId: channel.id, userId },
    });
    if (existing?.isActive) continue;
    if (existing) {
      await tx.channelMember.update({
        where: { id: existing.id },
        data: { isActive: true },
      });
    } else {
      await tx.channelMember.create({
        data: { userId, channelId: channel.id },
      });
    }
    await enqueueMembershipOutboxEvent(tx, "membership.channel.updated", {
      userId,
      channelId: channel.id,
      action: "add",
    });
  }
}

export const setMemberActive = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(422).json({ message: "User not found" });
    }
    const workspaceId = req.params.id;
    const memberId = req.params.memberId;
    const isActive = req.body?.isActive;
    if (typeof isActive !== "boolean") {
      return res.status(400).json({ message: "isActive must be true or false" });
    }

    const workspace = await prisma.workspace.findFirst({
      where: { id: workspaceId, isActive: true, deletedAt: null },
    });
    if (!workspace) {
      return res.status(422).json({ message: "Workspace not found" });
    }

    const requestingMember = await prisma.member.findFirst({
      where: { userId: user.id, workspaceId, isActive: true },
    });
    const isWorkspaceCreator = workspace.userId === user.id;
    if (!isWorkspaceCreator && requestingMember?.role !== "ADMIN") {
      return res.status(403).json({ message: "Only workspace admins can change workspace access" });
    }

    const targetMember = await prisma.member.findFirst({
      where: { id: memberId, workspaceId },
      include: { user: { select: { id: true, name: true, email: true } } },
    });
    if (!targetMember) {
      return res.status(422).json({ message: "Member not found in this workspace" });
    }

    if (isActive === targetMember.isActive) {
      return res.status(200).json({
        message: isActive ? "Workspace access is already on" : "Workspace access is already off",
        data: {
          memberId: targetMember.id,
          userId: targetMember.userId,
          userName: targetMember.user.name,
          isActive: targetMember.isActive,
          role: targetMember.role,
          workspaceId,
        },
      });
    }

    if (!isActive) {
      if (targetMember.userId === user.id) {
        return res.status(400).json({ message: "Cannot disable your own access" });
      }
      if (targetMember.userId === workspace.userId) {
        return res.status(400).json({ message: "Cannot disable the workspace owner" });
      }
      if (targetMember.role === "ADMIN") {
        const adminCount = await prisma.member.count({
          where: { workspaceId, isActive: true, role: "ADMIN", userId: { not: targetMember.userId } },
        });
        if (adminCount < 1) {
          return res.status(400).json({ message: "The last admin has to stay active" });
        }
      }
      await prisma.$transaction(async (tx) => {
        if (targetMember.role === "ADMIN") {
          await tx.$executeRaw`
            SELECT pg_advisory_xact_lock(hashtextextended(${`workspace-access:${workspaceId}`}, 0))
          `;
          const otherAdmins = await tx.member.count({
            where: { workspaceId, isActive: true, role: "ADMIN", userId: { not: targetMember.userId } },
          });
          if (otherAdmins < 1) {
            throw new MemberAccessError(400, "The last admin has to stay active");
          }
        }
        await tx.member.updateMany({
          where: { workspaceId, userId: targetMember.userId, isActive: true },
          data: { isActive: false },
        });
        await cleanupUserLeavingWorkspace(tx, targetMember.userId, workspaceId);
      });
    } else {
      await prisma.$transaction(async (tx) => {
        await tx.member.update({
          where: { id: targetMember.id },
          data: { isActive: true },
        });
        await restoreDefaultChannels(tx, targetMember.userId, workspaceId);
      });
    }

    try {
      await publishWorkspaceAccessChanged({
        userId: targetMember.userId,
        workspaceId,
        isActive,
      });
    } catch (error) {
      console.error("[workspace] Failed to publish workspace access change:", error);
    }

    return res.status(200).json({
      message: isActive
        ? `${targetMember.user.name ?? "This person"} can open this workspace again`
        : `${targetMember.user.name ?? "This person"} no longer has access to this workspace`,
      data: {
        memberId: targetMember.id,
        userId: targetMember.userId,
        userName: targetMember.user.name,
        isActive,
        role: targetMember.role,
        workspaceId,
      },
    });
  } catch (error) {
    if (error instanceof MemberAccessError) {
      return res.status(error.status).json({ message: error.message });
    }
    if (error instanceof ZodError) {
      const errors = formatError(error);
      return res.status(422).json({ message: "Invalid data", errors });
    }
    return res.status(500).json({ message: "Internal server error" });
  }
};

class MemberAccessError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}