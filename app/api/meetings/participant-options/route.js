import { NextResponse } from 'next/server';
import { buildParticipantDirectory } from '@/lib/meetingPipeline/participantIndex';

export const dynamic = 'force-dynamic';

/**
 * GET /api/meetings/participant-options — the participant suggestion directory
 * (People notes + DingTalk display names + Teams). Loaded once per uploader
 * mount; the client fuzzy-filters locally for responsive suggestions.
 */
export async function GET() {
  try {
    const directory = await buildParticipantDirectory();
    return NextResponse.json(directory);
  } catch (error) {
    console.error('Error building participant options:', error);
    return NextResponse.json(
      { error: 'Failed to load participant options' },
      { status: 500 },
    );
  }
}
