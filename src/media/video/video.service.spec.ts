import http from 'http';
import https from 'https';
import { AddressInfo, Socket } from 'net';
import { Test, TestingModule } from '@nestjs/testing';
import { VideoService } from './video.service';
import { StorageService } from '~/utility/storage/storage.service';
import { ConfigService } from '@nestjs/config';
import { MediaInfrastructure } from '../media.infra';
import { AuthService } from '~/auth/auth.service';
import { ProgramService } from '~/program/program.service';
import { UtilityService } from '~/utility/utility.service';
import { EntityManager } from 'typeorm/entity-manager/EntityManager';

describe('VideoService', () => {
  let service: VideoService;

  const mockConfigValues = {
    CF_STREAMING_KEY_ID: 'your-cf-streaming-key-id',
    CF_STREAMING_JWK: 'your-cf-streaming-jwk',
    AWS_S3_BUCKET_STORAGE: 'your-aws-s3-bucket-storage',
    AWS_STORAGE_CLOUDFRONT_URL: 'https://your-aws-storage-cloudfront-url',
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VideoService,
        StorageService,
        {
          provide: ConfigService,
          useValue: { getOrThrow: jest.fn(key => mockConfigValues[key]), get: jest.fn(key => mockConfigValues[key]) },
        },
        { provide: MediaInfrastructure, useValue: {} },
        { provide: AuthService, useValue: {} },
        { provide: ProgramService, useValue: {} },
        { provide: UtilityService, useValue: {} },
        { provide: EntityManager, useValue: {} },
      ],
    }).compile();

    service = module.get<VideoService>(VideoService);
  });

  afterEach(() => jest.resetAllMocks());

  describe('#parseManifestWithSignUrl', () => {
    it('should replace file name with special character with s3 format', async () => {
      const data = {
        manifest: '1080_01079.ts',
        key: 'vod/demo/a6/a63aa47f-4b8d-4364-a6e3-870a321b8758/output/hls/20240112155033_jvz-rxny-niu (2024-01-09 20_11 GMT+8)_1080/1080.m3u8 Expires=1705912183&Policy=test',
        signature: 'signature=test_signature',
      };
      const expectedUrl = `${mockConfigValues.AWS_STORAGE_CLOUDFRONT_URL}/vod/demo/a6/a63aa47f-4b8d-4364-a6e3-870a321b8758/output/hls/20240112155033_jvz-rxny-niu%20%282024-01-09%2020_11%20GMT%2B8%29_1080/1080_01079.ts?${data.signature}`;

      const signedManifest = await service.parseManifestWithSignUrl(data.manifest, data.key, data.signature);

      expect(signedManifest).toBe(expectedUrl);
    });
  });

  describe('#proxyMediaFile', () => {
    const key = 'vod/demo/a6/a63aa47f-4b8d-4364-a6e3-870a321b8758/output/hls/1080/1080_00001.ts';
    const servers: http.Server[] = [];
    const listen = (handler: http.RequestListener): Promise<{ server: http.Server; port: number }> =>
      new Promise(resolve => {
        const server = http.createServer(handler);
        servers.push(server);
        server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port }));
      });
    const within = <T>(promise: Promise<T>, label: string, ms = 2000): Promise<T> => {
      let timer: NodeJS.Timeout;
      return Promise.race([
        promise,
        new Promise<T>((_, reject) => (timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms))),
      ]).finally(() => clearTimeout(timer));
    };
    // the service talks https to the media CDN; point it at a local plain-http stand-in
    const useCdn = (port: number) =>
      jest
        .spyOn(https, 'get')
        .mockImplementation(((url: URL, options: http.RequestOptions, callback) =>
          http.get(
            { host: '127.0.0.1', port, path: `${url.pathname}${url.search}`, headers: options.headers, agent: false },
            callback,
          )) as typeof https.get);
    // the API side: every incoming request is relayed through proxyMediaFile
    const startRelay = async () => {
      let relayed: Promise<void>;
      let received: () => void;
      const requestReceived = new Promise<void>(resolve => (received = resolve));
      const { port } = await listen((_request, response) => {
        const expressLike = Object.assign(response, {
          status: (code: number) => {
            response.statusCode = code;
            return expressLike;
          },
        });
        relayed = service.proxyMediaFile(key, 'Expires=1&Signature=abc', undefined, expressLike as any, 'jest');
        relayed.catch(() => undefined);
        received();
      });
      return { port, requestReceived, relayed: () => relayed };
    };

    afterEach(async () => {
      jest.restoreAllMocks();
      await Promise.all(
        servers.splice(0).map(
          server =>
            new Promise(resolve => {
              server.closeAllConnections();
              server.close(resolve);
            }),
        ),
      );
    });

    it('relays the whole file to the viewer', async () => {
      const body = Buffer.alloc(256 * 1024, 7);
      const cdn = await listen((_request, response) => {
        response.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': body.length });
        response.end(body);
      });
      useCdn(cdn.port);
      const relay = await startRelay();

      const received = await within(
        new Promise<{ status: number; length: number; type: string }>((resolve, reject) => {
          http
            .get({ host: '127.0.0.1', port: relay.port, path: '/', agent: false }, response => {
              let length = 0;
              response.on('data', chunk => (length += chunk.length));
              response.on('end', () =>
                resolve({ status: response.statusCode, length, type: response.headers['content-type'] }),
              );
            })
            .on('error', reject);
        }),
        'viewer download',
      );

      expect(received).toEqual({ status: 200, length: body.length, type: 'video/mp2t' });
      await expect(within(relay.relayed(), 'relay promise')).resolves.toBeUndefined();
    });

    it('closes the CDN connection when the viewer disconnects mid-download', async () => {
      let cdnSocket: Socket;
      let cdnSocketClosed: Promise<void>;
      const cdn = await listen((request, response) => {
        cdnSocket = request.socket;
        cdnSocketClosed = new Promise(resolve => request.socket.once('close', () => resolve()));
        // a file that is still being sent: the first part goes out, the rest never does
        response.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': 8 * 1024 * 1024 });
        response.write(Buffer.alloc(64 * 1024, 7));
      });
      useCdn(cdn.port);
      const relay = await startRelay();

      await within(
        new Promise<void>((resolve, reject) => {
          const viewer = http.get({ host: '127.0.0.1', port: relay.port, path: '/', agent: false }, response => {
            response.once('data', () => {
              viewer.destroy();
              resolve();
            });
          });
          viewer.on('error', reject);
        }),
        'viewer first bytes',
      );

      await within(cdnSocketClosed, 'CDN connection closed');
      expect(cdnSocket.destroyed).toBe(true);
      await expect(within(relay.relayed(), 'relay promise')).resolves.toBeUndefined();
    });

    it('closes the CDN connection when the viewer disconnects before the CDN answers', async () => {
      let cdnRequested: () => void;
      const cdnRequestReceived = new Promise<void>(resolve => (cdnRequested = resolve));
      let cdnSocketClosed: Promise<void>;
      const cdn = await listen(request => {
        // the CDN has the request but has not answered yet
        cdnSocketClosed = new Promise(resolve => request.socket.once('close', () => resolve()));
        cdnRequested();
      });
      useCdn(cdn.port);
      const relay = await startRelay();

      const viewer = http.get({ host: '127.0.0.1', port: relay.port, path: '/', agent: false });
      viewer.on('error', () => undefined);
      await within(cdnRequestReceived, 'CDN request received');
      viewer.destroy();

      await within(cdnSocketClosed, 'CDN connection closed');
      await expect(within(relay.relayed(), 'relay promise')).resolves.toBeUndefined();
    });

    it('does not contact the CDN when the viewer disconnected before the relay started', async () => {
      const cdn = await listen((_request, response) => response.end('unexpected'));
      const cdnSpy = useCdn(cdn.port);
      let relayed: Promise<void>;
      let relayStarted: () => void;
      const relayStart = new Promise<void>(resolve => (relayStarted = resolve));
      // the API side here only calls proxyMediaFile once the viewer's connection is gone,
      // like a request that is cancelled while it is still in the middleware in front of the handler
      const { port } = await listen((_request, response) => {
        const expressLike = Object.assign(response, {
          status: (code: number) => {
            response.statusCode = code;
            return expressLike;
          },
        });
        response.once('close', () => {
          relayed = service.proxyMediaFile(key, 'Expires=1&Signature=abc', undefined, expressLike as any, 'jest');
          relayStarted();
        });
      });

      const viewer = http.get({ host: '127.0.0.1', port, path: '/', agent: false });
      viewer.on('error', () => undefined);
      viewer.once('socket', socket => socket.once('connect', () => setTimeout(() => viewer.destroy(), 20)));

      await within(relayStart, 'relay started after the viewer left');
      await expect(within(relayed, 'relay promise')).resolves.toBeUndefined();
      expect(cdnSpy).not.toHaveBeenCalled();
    });

    it('rejects when the CDN cannot be reached', async () => {
      const cdn = await listen(() => undefined);
      await new Promise(resolve => cdn.server.close(resolve));
      useCdn(cdn.port);
      const relay = await startRelay();

      const viewer = http.get({ host: '127.0.0.1', port: relay.port, path: '/', agent: false });
      viewer.on('error', () => undefined);
      await within(relay.requestReceived, 'relay request received');

      await expect(within(relay.relayed(), 'relay promise')).rejects.toThrow();
      viewer.destroy();
    });
  });
});
