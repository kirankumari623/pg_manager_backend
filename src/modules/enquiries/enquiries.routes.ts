import { Router } from "express";
import { z } from "zod";
import { EnquiryStatus, Prisma, Role } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { HttpError } from "../../lib/httpError";
import { asyncHandler } from "../../utils/asyncHandler";
import { validateBody } from "../../middleware/validate";
import { authenticate, orgIdOf, requireRole } from "../../middleware/auth";

const statusSchema = z.object({ status: z.nativeEnum(EnquiryStatus) });

export const enquiriesRouter = Router();
enquiriesRouter.use(authenticate, requireRole(Role.OWNER, Role.STAFF));

// GET /api/enquiries?status=NEW&propertyId=...  -> people who asked about your PGs
enquiriesRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const where: Prisma.EnquiryWhereInput = { organizationId: orgIdOf(req) };
    if (typeof req.query.status === "string") {
      const parsed = z.nativeEnum(EnquiryStatus).safeParse(req.query.status.toUpperCase());
      if (!parsed.success) throw HttpError.badRequest("Invalid status");
      where.status = parsed.data;
    }
    if (typeof req.query.propertyId === "string") where.propertyId = req.query.propertyId;

    const [enquiries, newCount] = await Promise.all([
      prisma.enquiry.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: 200,
        include: { property: { select: { id: true, name: true } } },
      }),
      prisma.enquiry.count({ where: { organizationId: orgIdOf(req), status: EnquiryStatus.NEW } }),
    ]);
    res.json({ newCount, enquiries });
  })
);

// PATCH /api/enquiries/:id  { "status": "CONTACTED" }
enquiriesRouter.patch(
  "/:id",
  validateBody(statusSchema),
  asyncHandler(async (req, res) => {
    const organizationId = orgIdOf(req);
    const existing = await prisma.enquiry.findFirst({ where: { id: req.params.id, organizationId } });
    if (!existing) throw HttpError.notFound("Enquiry not found");
    const enquiry = await prisma.enquiry.update({ where: { id: existing.id }, data: { status: req.body.status } });
    res.json({ enquiry });
  })
);
