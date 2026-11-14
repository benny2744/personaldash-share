import { NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { errorResponse } from '@/lib/api';
import { suggestCalendarEvents } from '@/lib/meetings/calendarMatch';
import { toDateStr } from '@/lib/dates';

export const dynamic = 'force-dynamic';

/**
 * GET /api/meetings/[id]/calendar-candidates — ranked same-day calendar
 * occurrences for a meeting note. Ranking is advisory only; linking happens
 * explicitly via PATCH /api/meetings/[id].
 */
export async function GET(request, { params }) {
  const { id } = await params;

  try {
    const meeting = await prisma.meeting.findFirst({
      where: { id, note: { deletedAt: null } },
      select: { id: true, title: true, meetingDate: true, attendees: true },
    });

    if (!meeting) {
      return NextResponse.json({ error: 'Meeting not found' }, { status: 404 });
    }
    if (!meeting.meetingDate) {
      return errorResponse(
        'Meeting has no date — set the meeting date first',
        400,
      );
    }

    const candidates = await suggestCalendarEvents(meeting);
    return NextResponse.json({
      meetingId: meeting.id,
      meetingDate: toDateStr(new Date(meeting.meetingDate)),
      candidates,
    });
  } catch (error) {
    console.error('Error fetching calendar candidates:', error);
    return NextResponse.json(
      { error: 'Failed to fetch calendar candidates' },
      { status: 500 },
    );
  }
}
