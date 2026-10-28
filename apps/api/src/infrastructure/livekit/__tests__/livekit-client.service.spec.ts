import { TrackType } from 'livekit-server-sdk';
import { LiveKitClientService } from '../livekit-client.service';
import type { AppConfig } from '../../../config/env.config';

const listParticipants = jest.fn();

jest.mock('livekit-server-sdk', () => {
  const actual = jest.requireActual('livekit-server-sdk');
  return {
    ...actual,
    RoomServiceClient: jest.fn().mockImplementation(() => ({
      listParticipants: (...args: unknown[]) => listParticipants(...args),
    })),
    EgressClient: jest.fn().mockImplementation(() => ({})),
  };
});

function makeService(): LiveKitClientService {
  const config = {
    livekit: { url: 'ws://localhost:7880', apiKey: 'key', apiSecret: 'secret' },
    minio: {
      egressEndpoint: 'minio',
      port: 9000,
      accessKey: 'a',
      secretKey: 's',
      region: 'us-east-1',
      bucket: 'b',
    },
  } as unknown as AppConfig;
  return new LiveKitClientService(config);
}

describe('LiveKitClientService.listAudioTracks', () => {
  beforeEach(() => listParticipants.mockReset());

  it('returns every published audio track, including muted ones', async () => {
    // Regression: a patient who waited in the room with the mic off was
    // skipped by the recording catch-up and never made it into the final
    // file — LiveKit sends no webhook on unmute, so this enumeration is the
    // only chance to start their egress.
    listParticipants.mockResolvedValue([
      {
        identity: 'doctor-1',
        tracks: [
          { sid: 'TR_doc_audio', type: TrackType.AUDIO, muted: false },
          { sid: 'TR_doc_video', type: TrackType.VIDEO, muted: false },
        ],
      },
      {
        identity: 'patient-anon-1',
        tracks: [{ sid: 'TR_pat_audio', type: TrackType.AUDIO, muted: true }],
      },
    ]);

    const tracks = await makeService().listAudioTracks('room-1');

    expect(listParticipants).toHaveBeenCalledWith('room-1');
    expect(tracks).toEqual([
      { identity: 'doctor-1', trackSid: 'TR_doc_audio' },
      { identity: 'patient-anon-1', trackSid: 'TR_pat_audio' },
    ]);
  });

  it('skips participants without tracks and returns [] when LiveKit is unreachable', async () => {
    listParticipants.mockResolvedValueOnce([{ identity: 'doctor-1' }]);
    expect(await makeService().listAudioTracks('room-1')).toEqual([]);

    listParticipants.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    expect(await makeService().listAudioTracks('room-1')).toEqual([]);
  });
});
