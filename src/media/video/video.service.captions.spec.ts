import { Test, TestingModule } from '@nestjs/testing';
import { VideoService } from './video.service';
import { StorageService } from '~/utility/storage/storage.service';
import { ConfigService } from '@nestjs/config';
import { MediaInfrastructure } from '../media.infra';
import { AuthService } from '~/auth/auth.service';
import { ProgramService } from '~/program/program.service';
import { UtilityService } from '~/utility/utility.service';
import { EntityManager } from 'typeorm/entity-manager/EntityManager';

// Caption files are written to / removed from the storage bucket with the server's own access:
// only staff of the app the attachment belongs to may do it, and only inside that attachment's caption folder.
describe('VideoService captions', () => {
  let service: VideoService;
  let storage: {
    saveFileInBucketStorage: jest.Mock;
    listFilesInBucketStorage: jest.Mock;
    deleteFileAtBucketStorage: jest.Mock;
  };
  let mediaInfra: { getById: jest.Mock };

  const cdn = 'https://cdn.example';
  const converted = {
    id: 'att1',
    appId: 'appA',
    options: { cloudfront: { playPaths: { hls: `${cdn}/vod/appA/ab/att1/output/hls/lesson.m3u8` } } },
  };
  const migrated = {
    id: 'att2',
    appId: 'appA',
    options: { cloudfront: { path: `${cdn}/vod/appA/cd/att2/manifest/lesson.m3u8` } },
  };
  const member = (overrides: Record<string, any> = {}) =>
    ({ appId: 'appA', memberId: 'm1', role: 'general-member', permissions: [], ...overrides } as any);
  const staff = member({ permissions: ['MEDIA_LIBRARY_ADMIN'] });
  const file = Buffer.from('WEBVTT');

  beforeEach(async () => {
    storage = {
      saveFileInBucketStorage: jest.fn().mockResolvedValue(undefined),
      listFilesInBucketStorage: jest.fn().mockResolvedValue({
        Contents: [{ Key: 'vod/appA/ab/att1/captions/zh.vtt' }, { Key: 'vod/appA/ab/att1/captions/en.vtt' }],
      }),
      deleteFileAtBucketStorage: jest.fn().mockResolvedValue(undefined),
    };
    mediaInfra = { getById: jest.fn(async (id: string) => ({ att1: converted, att2: migrated }[id] || null)) };
    const config = { AWS_STORAGE_CLOUDFRONT_URL: cdn };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VideoService,
        { provide: StorageService, useValue: storage },
        { provide: ConfigService, useValue: { getOrThrow: jest.fn(key => config[key] || key), get: jest.fn() } },
        { provide: MediaInfrastructure, useValue: mediaInfra },
        { provide: AuthService, useValue: {} },
        { provide: ProgramService, useValue: {} },
        { provide: UtilityService, useValue: {} },
        { provide: EntityManager, useValue: {} },
      ],
    }).compile();
    service = module.get<VideoService>(VideoService);
  });

  describe('#uploadCaption', () => {
    it.each([
      ['a converted video', 'att1', 'vod/appA/ab/att1/captions/zh.vtt'],
      ['a migrated video', 'att2', 'vod/appA/cd/att2/text/zh-TW.vtt'],
    ])('stores the caption of %s as text/vtt', async (_label, id, key) => {
      await expect(service.uploadCaption(id, key, file, staff)).resolves.toBe(key);
      expect(storage.saveFileInBucketStorage).toHaveBeenCalledWith({ Body: file, Key: key, ContentType: 'text/vtt' });
    });

    it.each([
      ['a member account that is not staff', member()],
      ['staff of another app', member({ appId: 'appB', permissions: ['MEDIA_LIBRARY_ADMIN'] })],
      ['the owner of another app', member({ appId: 'appB', role: 'app-owner' })],
      ['no caller', undefined],
    ])('refuses %s', async (_label, caller) => {
      await expect(
        service.uploadCaption('att1', 'vod/appA/ab/att1/captions/zh.vtt', file, caller),
      ).rejects.toMatchObject({ code: 'E_ATTACHMENT_FORBIDDEN' });
      expect(storage.saveFileInBucketStorage).not.toHaveBeenCalled();
    });

    it.each([
      ['another folder of the bucket', 'attachments/appA/abcd/text/x.vtt'],
      ['the caption folder of another attachment', 'vod/appA/cd/att2/text/zh.vtt'],
      ['a sub folder', 'vod/appA/ab/att1/captions/a/zh.vtt'],
      ['a dot-dot path', 'vod/appA/ab/att1/captions/../zh.vtt'],
      ['another extension', 'vod/appA/ab/att1/captions/zh.html'],
      ['an upper-case extension', 'vod/appA/ab/att1/captions/zh.VTT'],
      ['the folder itself', 'vod/appA/ab/att1/captions/'],
      ['a missing key', undefined],
    ])('does not write to %s', async (_label, key) => {
      await expect(service.uploadCaption('att1', key as string, file, staff)).rejects.toMatchObject({
        code: 'E_CAPTION_KEY',
      });
      expect(storage.saveFileInBucketStorage).not.toHaveBeenCalled();
    });

    it('reports a missing attachment', async () => {
      await expect(service.uploadCaption('nope', 'vod/appA/x/captions/zh.vtt', file, staff)).rejects.toMatchObject({
        code: 'E_ATTACHMENT',
      });
    });
  });

  describe('#deleteCaptions', () => {
    it('removes the caption of the given language only', async () => {
      await expect(service.deleteCaptions('att1', 'zh', staff)).resolves.toEqual([
        `${cdn}/vod/appA/ab/att1/captions/zh.vtt`,
      ]);
      expect(storage.deleteFileAtBucketStorage).toHaveBeenCalledTimes(1);
      expect(storage.deleteFileAtBucketStorage).toHaveBeenCalledWith({ Key: 'vod/appA/ab/att1/captions/zh.vtt' });
    });

    it('does not match on the folders of the key', async () => {
      await expect(service.deleteCaptions('att1', 'att1', staff)).resolves.toEqual([]);
      await expect(service.deleteCaptions('att1', 'appA', staff)).resolves.toEqual([]);
      expect(storage.deleteFileAtBucketStorage).not.toHaveBeenCalled();
    });

    it.each(['../zh', 'a/b', '.vtt', 'x'.repeat(40)])('refuses the name %s', async name => {
      await expect(service.deleteCaptions('att1', name, staff)).rejects.toMatchObject({ code: 'E_CAPTION_KEY' });
      expect(storage.deleteFileAtBucketStorage).not.toHaveBeenCalled();
    });

    it.each([
      ['a member account that is not staff', member()],
      ['staff of another app', member({ appId: 'appB', permissions: ['MEDIA_LIBRARY_ADMIN'] })],
    ])('refuses %s', async (_label, caller) => {
      await expect(service.deleteCaptions('att1', 'zh', caller)).rejects.toMatchObject({
        code: 'E_ATTACHMENT_FORBIDDEN',
      });
      expect(storage.listFilesInBucketStorage).not.toHaveBeenCalled();
      expect(storage.deleteFileAtBucketStorage).not.toHaveBeenCalled();
    });
  });

  describe('#getCaptionsForMember', () => {
    it('lists the captions for an account of the same app', async () => {
      await expect(service.getCaptionsForMember('att1', member())).resolves.toEqual([
        `${cdn}/vod/appA/ab/att1/captions/zh.vtt`,
        `${cdn}/vod/appA/ab/att1/captions/en.vtt`,
      ]);
      expect(storage.listFilesInBucketStorage).toHaveBeenCalledWith({ Prefix: 'vod/appA/ab/att1/captions' });
    });

    it('refuses an account of another app', async () => {
      await expect(service.getCaptionsForMember('att1', member({ appId: 'appB' }))).rejects.toMatchObject({
        code: 'E_ATTACHMENT_FORBIDDEN',
      });
      expect(storage.listFilesInBucketStorage).not.toHaveBeenCalled();
    });
  });
});
