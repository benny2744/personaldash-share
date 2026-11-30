import { NextResponse } from 'next/server';
import prisma from '@/lib/db';

export const dynamic = 'force-dynamic';

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  
  const status = searchParams.getAll('status');
  const project = searchParams.get('project');
  const priority = searchParams.getAll('priority');
  const overdue = searchParams.get('overdue') === 'true';
  const filepath = searchParams.get('filepath');
  const includeMeetings = searchParams.get('include') === 'meetings';

  const where = { note: { deletedAt: null } };

  if (status.length > 0) {
    where.status = { in: status, mode: 'insensitive' };
  }

  if (project) {
    where.project = project;
  }

  if (priority.length > 0) {
    where.priority = { in: priority };
  }

  if (overdue) {
    where.whenDate = { lt: new Date() };
    where.status = { notIn: ['Done', 'done', 'Archived', 'archived'] };
  }

  if (filepath) {
    where.note = { filepath, deletedAt: null };
  }

  try {
    const tasks = await prisma.task.findMany({
      where,
      orderBy: [
        { whenDate: 'asc' },
        { priority: 'desc' },
        { updatedAt: 'desc' },
      ],
      include: {
        note: {
          select: {
            filepath: true,
            fileModifiedAt: true,
            ...(includeMeetings && { frontmatterJson: true }),
          }
        }
      }
    });

    const result = tasks.map(({ note, ...task }) => {
      const { frontmatterJson, ...file } = note;
      const links = frontmatterJson?.Meetings;
      return {
        ...task,
        note: file,
        fileModifiedAt: file.fileModifiedAt ?? null,
        ...(includeMeetings && {
          meetings: (Array.isArray(links) ? links : [links]).filter(link => typeof link === 'string' && link),
        }),
      };
    });

    return NextResponse.json(result);
  } catch (error) {
    console.error('Error fetching tasks:', error);
    return NextResponse.json({ error: 'Failed to fetch tasks' }, { status: 500 });
  }
}
