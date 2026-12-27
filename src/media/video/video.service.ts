import { subtle } from 'crypto';
import https from 'https';
import { Response } from 'express';
import { EntityManager } from 'typeorm';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectEntityManager } from '@nestjs/typeorm';


import { APIException } from '~/api.excetion';
import { ProgramService } from '~/program/program.service';
import { UtilityService } from '~/utility/utility.service';

import { MediaInfrastructure } from '../media.infra';
import { CfVideoStreamOptions, CloudfrontVideoOptions } from './video.type';

// proxyMediaFile only relays segment/caption files; constrain the
// user-controlled key/query to those shapes (CodeQL js/request-forgery)
const MEDIA_KEY_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ()._/-]*\.(ts|vtt|mp4)$/u;
const MEDIA_SIGNATURE_PATTERN = /^[A-Za-z0-9~_.&=-]*$/;
// Only the prefixes the media CDN serves with a signed URL are relayed. Other keys of the storage bucket
// (attachments/, audios/, ...) are readable on the CDN without a signature, so relaying them would publish
// them on the site's own domain.
const MEDIA_RELAY_PREFIXES: ReadonlyArray<string> = ['vod/', 'vod-cf/'];
// What the relay answers with is decided by the extension, never by the stored object: a file stored with
// another type (text/html, ...) must not be rendered as a page on the site's domain.
const MEDIA_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ts: 'video/mp2t',
  vtt: 'text/vtt; charset=utf-8',
  mp4: 'video/mp4',
};
// caption files are <language code>.vtt inside the attachment's own caption folder
const CAPTION_FILE_PATTERN = /^[A-Za-z0-9_-]{1,32}\.vtt$/;
const CAPTION_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}(\.vtt)?$/;
const MEDIA_RANGE_PATTERN = /^bytes=[0-9,-]+$/;
// printable ASCII only — keeps CRLF and other header-injection input out
const MEDIA_USER_AGENT_PATTERN = /^[\x20-\x7E]{1,256}$/;
import { AuthService } from '~/auth/auth.service';
import { JwtMember } from '~/auth/auth.dto';
import { isStaffAccount } from '~/auth/authorization.helper';
import { Attachment } from '../attachment.entity';
import { StorageService } from '~/utility/storage/storage.service';
import { getSignedUrl } from 'aws-cloudfront-sign';

@Injectable()
export class VideoService {
  private readonly cfStreamingKeyId: string;
  private readonly cfStreamingJwk: string;
  private readonly awsS3BucketStorage: string;
  private readonly awsStorageCloudFrontUrl: string;
  private readonly awsCloudfrontKeyPairId: string;
  private readonly awsCloudfrontPrivateKey: string;
  private readonly sameOriginMediaPublicPath: string;
  constructor(
    private readonly configService: ConfigService<{
      CF_STREAMING_KEY_ID: string;
      CF_STREAMING_JWK: string;
      AWS_S3_BUCKET_STORAGE: string;
      AWS_STORAGE_CLOUDFRONT_URL: string;
      AWS_CLOUDFRONT_KEY_PAIR_ID: string;
      AWS_CLOUDFRONT_PRIVATE_KEY: string;
      SAME_ORIGIN_MEDIA_PUBLIC_PATH: string;
    }>,
    private readonly mediaInfra: MediaInfrastructure,
    private readonly authService: AuthService,
    private readonly programService: ProgramService,
    private readonly utilityService: UtilityService,
    private readonly storageService: StorageService,
    @InjectEntityManager() private readonly entityManager: EntityManager,
  ) {
    this.cfStreamingKeyId = configService.getOrThrow('CF_STREAMING_KEY_ID');
    this.cfStreamingJwk = configService.getOrThrow('CF_STREAMING_JWK');
    this.awsS3BucketStorage = configService.getOrThrow('AWS_S3_BUCKET_STORAGE');
    this.awsStorageCloudFrontUrl = configService.getOrThrow('AWS_STORAGE_CLOUDFRONT_URL');
    this.awsCloudfrontKeyPairId = configService.getOrThrow('AWS_CLOUDFRONT_KEY_PAIR_ID');
    this.awsCloudfrontPrivateKey = configService.getOrThrow('AWS_CLOUDFRONT_PRIVATE_KEY');
    this.sameOriginMediaPublicPath = configService.get('SAME_ORIGIN_MEDIA_PUBLIC_PATH') || '/api/v2/videos';
  }

  async generateCfVideoToken(videoId: string, authToken?: string) {
    const isAbleToGenerate = await this.isAbleToGenerate(videoId, authToken);
    if (!isAbleToGenerate) {
      throw new APIException({
        code: 'E_SIGN_URL',
        message: `the content is not for trial`,
      });
    }

    const cfOptions = await this.getCfOptions(videoId);
    if (cfOptions === null) {
      throw new APIException({
        code: 'E_ATTACHMENT',
        message: `cannot get the attachment: no cloudflare options or no attachment`,
      });
    }
    const { uid: cfUid } = cfOptions;
    const videoToken = await this.generateCfStreamingToken(cfUid);

    return { videoToken, cfOptions };
  }

  /**
   * TODO:
   *  Different ProgramContents may overlap with same Attachment,
   *  DisplayMode conceal, loginToTrail, payToWatch requires login, but not trail.
   *  If ProgramContents contains both login and non-login state would not able to determines return boolean.
   *  Thus, currently if one of ProgramContent contains trail will return true by default.
   */
  private async isAbleToGenerate(videoId: string, authToken?: string): Promise<boolean> {
    const programContents = await this.programService.getProgramContentByAttachmentId(videoId);
    if (programContents.some(({ displayMode }) => displayMode === 'trial')) {
      return true;
    }

    try {
      this.authService.verify(authToken);
    } catch {
      return false;
    }
    return true;
  }

  private async getCfOptions(id: string): Promise<CfVideoStreamOptions | null> {
    try {
      const attachment = await this.mediaInfra.getById(id, this.entityManager);
      return attachment.options.cloudflare as CfVideoStreamOptions;
    } catch (error) {
      console.error(error);
      return null;
    }
  }

  private async generateCfStreamingToken(cfUid: string): Promise<string> {
    const encoder = new TextEncoder();
    const expiresIn = Math.floor(Date.now() / 1000) + 3600 * 6;
    const headers = {
      alg: 'RS256',
      kid: this.cfStreamingKeyId,
    };
    const data = {
      sub: cfUid,
      kid: this.cfStreamingKeyId,
      exp: expiresIn,
      accessRules: [
        {
          type: 'any',
          action: 'allow',
        },
      ],
    };

    const token = `${this.utilityService.objectToBase64url(headers)}.${this.utilityService.objectToBase64url(data)}`;

    const jwk = JSON.parse(atob(this.cfStreamingJwk));
    const key = await subtle.importKey(
      'jwk',
      jwk,
      {
        name: 'RSASSA-PKCS1-v1_5',
        hash: 'SHA-256',
      },
      false,
      ['sign'],
    );

    const signature = await subtle.sign({ name: 'RSASSA-PKCS1-v1_5' }, key, encoder.encode(token));

    const signedToken = `${token}.${this.utilityService.arrayBufferToBase64Url(signature)}`;

    return signedToken;
  }

  // Caption files are written to / removed from the storage bucket with the server's own access, so the
  // caller has to be staff of the app the attachment belongs to.
  private async getAttachmentInCallerApp(
    attachmentId: string,
    member: JwtMember | undefined,
    staffOnly: boolean,
  ): Promise<Attachment> {
    const attachment = await this.mediaInfra.getById(attachmentId, this.entityManager);
    if (!attachment) {
      throw new APIException({
        code: 'E_ATTACHMENT',
        message: `cannot get the attachment`,
      });
    }
    if (!member?.appId || attachment.appId !== member.appId || (staffOnly && !isStaffAccount(member))) {
      throw new APIException(
        { code: 'E_ATTACHMENT_FORBIDDEN', message: 'no permission for the captions of this attachment' },
        403,
      );
    }
    return attachment;
  }

  public async uploadCaption(
    attachmentId: string,
    key: string,
    buffer: Buffer,
    member: JwtMember | undefined,
  ): Promise<string> {
    const attachment = await this.getAttachmentInCallerApp(attachmentId, member, true);
    // the admin sends <caption folder of the attachment>/<language>.vtt; nothing else may be written
    const prefix = this.getCaptionPrefix(attachment.options);
    if (
      typeof key !== 'string' ||
      !prefix ||
      !key.startsWith(`${prefix}/`) ||
      !CAPTION_FILE_PATTERN.test(key.slice(prefix.length + 1))
    ) {
      throw new APIException({
        code: 'E_CAPTION_KEY',
        message: 'caption key must be <language>.vtt inside the caption folder of this attachment',
      });
    }
    await this.storageService.saveFileInBucketStorage({ Body: buffer, Key: key, ContentType: 'text/vtt' });
    return key;
  }

  private isVideoSourceFromMediaConvert(videoOptions: any): boolean {
    const isCreatedByMediaConvert = videoOptions?.cloudfront?.playPaths?.hls ? true : false;
    return isCreatedByMediaConvert;
  }

  // storage key prefix of the attachment's caption folder (no leading slash)
  private getCaptionPrefix(options: any): string {
    const isCreatedByMediaConvert = this.isVideoSourceFromMediaConvert(options);
    const pathname = isCreatedByMediaConvert
      ? new URL(options?.cloudfront?.playPaths?.hls).pathname
      : new URL(options?.cloudfront?.path).pathname;
    const prefix = isCreatedByMediaConvert
      ? pathname.split('/').slice(0, -3).join('/') + '/captions'
      : pathname.split('/').slice(0, -2).join('/') + '/text';
    return prefix.substring(1);
  }

  // for the captions endpoint: the attachment has to belong to the caller's app
  public async getCaptionsForMember(attachmentId: string, member: JwtMember | undefined): Promise<Array<string>> {
    await this.getAttachmentInCallerApp(attachmentId, member, false);
    return this.getCaptions(attachmentId);
  }

  public async getCaptions(attachmentId: string): Promise<Array<string>> {
    const attachment = await this.mediaInfra.getById(attachmentId, this.entityManager);
    const { options } = attachment;
    const captionKeys = [];

    const list = await this.storageService.listFilesInBucketStorage({
      Prefix: this.getCaptionPrefix(options),
    });
    if (list?.Contents) {
      for (let index = 0; index < list.Contents.length; index++) {
        const keyWithCloudfrontHost = `${this.awsStorageCloudFrontUrl}/${list.Contents[index].Key}`;
        captionKeys.push(keyWithCloudfrontHost);
      }
    }

    const result = captionKeys
      .filter(key => key.includes('.vtt'))
      .sort((a, b) => {
        if (a.includes('zh.vtt')) {
          return -1;
        } else if (b.includes('zh.vtt')) {
          return 1;
        } else {
          return 0;
        }
      });
    return result;
  }

  public async deleteCaptions(
    attachmentId: string,
    filename: string,
    member: JwtMember | undefined,
  ): Promise<Array<string>> {
    await this.getAttachmentInCallerApp(attachmentId, member, true);
    if (typeof filename !== 'string' || !CAPTION_NAME_PATTERN.test(filename)) {
      throw new APIException({ code: 'E_CAPTION_KEY', message: 'invalid caption name' });
    }
    const keys = await this.getCaptions(attachmentId);

    // match on the file name only: the folders of the key (app id, attachment id) are not part of the caption name
    const keysNeedToDelete = keys.filter(key => new URL(key).pathname.split('/').pop().includes(filename));
    for (const key of keysNeedToDelete) {
      await this.storageService.deleteFileAtBucketStorage({ Key: new URL(key).pathname.substring(1) });
    }
    return keysNeedToDelete;
  }

  public async parseManifestWithSignUrl(manifest: string, key: string, signature: string): Promise<string> {
    const signedManifest = manifest
      .split('\n')
      .filter(row => !row.includes('#EXT-X-MEDIA:TYPE=SUBTITLES')) // remove caption in m3u8, we will get vtt in frontend
      .map(row => {
        if (row.includes('.m3u8')) {
          // hls m3u8
          if (row.includes('URI=')) {
            return `${row.split('?')[0].split('.m3u8')[0]}.m3u8?${signature}"`;
          }
          return `${row.split('?')[0].split('.m3u8')[0]}.m3u8?${signature}`;
        } else if (row.includes('.ts')) {
          // hls segments: emit the bare segment name so the player resolves it
          // against this manifest's URL and the request comes back through this
          // API (single-domain policy)
          return `${row.split('?')[0]}?${signature}`;
        } else if (row.includes('.mp4')) {
          // dash segments: relative BaseURL resolves against the mpd's URL,
          // keeping segments same-origin
          return row.replace('</BaseURL>', `?${signature}</BaseURL>`);
        } else {
          return row;
        }
      })
      .map(row => row.replace(',SUBTITLES="group_subtitle"', ''))
      .join('\n');
    return signedManifest;
  }

  private async getCloudfrontOptions(id: string): Promise<CloudfrontVideoOptions | null> {
    try {
      const attachment = await this.mediaInfra.getById(id, this.entityManager);
      return attachment.options.cloudfront as CloudfrontVideoOptions;
    } catch (error) {
      console.error(error);
      return null;
    }
  }

  public async generateCloudfrontSignedUrl(videoId: string, authToken?: string) {
    const isAbleToGenerate = await this.isAbleToGenerate(videoId, authToken);
    if (!isAbleToGenerate) {
      throw new APIException({
        code: 'E_SIGN_URL',
        message: `the content is not for trial`,
      });
    }

    const cloudfrontOptions = await this.getCloudfrontOptions(videoId);
    if (cloudfrontOptions === null) {
      throw new APIException({
        code: 'E_ATTACHMENT',
        message: `cannot get the attachment: no cloudfront options or no attachment`,
      });
    }
    const { path, playPaths } = cloudfrontOptions;
    if (!path && !playPaths) {
      throw new APIException({
        code: 'E_ATTACHMENT',
        message: `cannot get the attachment: no path in cloudfront option`,
      });
    }

    const videoUrl = playPaths?.hls ? `${playPaths.hls.split('hls')[0]}*` : `${path.split('manifest')[0]}*`;
    const captionUrl = playPaths?.hls
      ? `${playPaths.hls.split('output')[0]}captions/*`
      : `${path.split('manifest')[0]}*`;
    const videoUrlSignature = this.signCloudfrontUrl(videoUrl);
    const captionUrlSignature = this.signCloudfrontUrl(captionUrl);
    const captionPaths = await this.getCaptions(videoId);
    // single-domain policy: captions are served through this API's public path
    const captionSignedUrls = captionPaths.map(
      captionUrl => `${this.sameOriginMediaPublicPath}${new URL(captionUrl).pathname}${captionUrlSignature}`,
    );

    const hlsPath = cloudfrontOptions?.playPaths
      ? `${new URL(cloudfrontOptions.playPaths.hls).pathname}${videoUrlSignature}`
      : null;
    const dashPath = cloudfrontOptions?.playPaths
      ? `${new URL(cloudfrontOptions.playPaths.dash).pathname}${videoUrlSignature}`
      : null;
    const cloudfrontMigratedHlsPath = cloudfrontOptions?.path
      ? `${new URL(cloudfrontOptions.path).pathname}${videoUrlSignature}`
      : null;

    return {
      videoSignedPaths: {
        hlsPath,
        dashPath,
        cloudfrontMigratedHlsPath,
      },
      captionSignedUrls,
    };
  }

  private signCloudfrontUrl(url: string): string {
    const options = {
      keypairId: this.awsCloudfrontKeyPairId,
      privateKeyString: this.awsCloudfrontPrivateKey,
      expireTime: new Date().getTime() + 6400000,
    };
    const signedUrl = getSignedUrl(url, options);
    const signature = new URL(signedUrl).search;
    return signature;
  }

  // pass-through for cdn.same_origin tenants: fetch the file from the media CDN
  // with the original signed query (the CDN still validates the signature) and
  // pipe it back on this domain
  public proxyMediaFile(
    key: string,
    signature: string,
    range: string | undefined,
    response: Response,
    userAgent?: string,
  ): Promise<void> {
    if (
      !MEDIA_KEY_PATTERN.test(key) ||
      key.split('/').includes('..') ||
      !MEDIA_SIGNATURE_PATTERN.test(signature) ||
      !MEDIA_RELAY_PREFIXES.some(prefix => key.startsWith(prefix))
    ) {
      throw new APIException({ code: 'E_MEDIA_KEY', message: 'invalid media path' });
    }
    const contentType = MEDIA_CONTENT_TYPES[key.slice(key.lastIndexOf('.') + 1)];
    const base = new URL(this.awsStorageCloudFrontUrl);
    const upstreamUrl = new URL(`${this.awsStorageCloudFrontUrl}/${key}${signature ? `?${signature}` : ''}`);
    if (upstreamUrl.origin !== base.origin) {
      throw new APIException({ code: 'E_MEDIA_KEY', message: 'invalid media path' });
    }
    const safeRange = range && MEDIA_RANGE_PATTERN.test(range) ? range : undefined;
    // the CDN rejects requests without a User-Agent (403), and node's https.get
    // sends none by default — forward the viewer's, with a fallback
    const headers: Record<string, string> = {
      'user-agent': userAgent && MEDIA_USER_AGENT_PATTERN.test(userAgent) ? userAgent : 'lodestar-server',
    };
    if (safeRange) {
      headers.range = safeRange;
    }
    if (response.destroyed) {
      // the viewer disconnected before this request got here; there is nobody to relay to
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let upstreamEnded = false;
      const settle = (error?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        error ? reject(error) : resolve();
      };
      const upstream = https.get(upstreamUrl, { headers }, upstreamRes => {
        if (response.destroyed) {
          // the viewer left while the CDN was answering; there is nobody to relay to
          upstreamRes.destroy();
          settle();
          return;
        }
        const status = upstreamRes.statusCode || 502;
        response.status(status);
        for (const header of ['content-length', 'accept-ranges', 'content-range', 'cache-control']) {
          const value = upstreamRes.headers[header];
          value && response.setHeader(header, value as string);
        }
        // the CDN's own content-type is not passed on (see MEDIA_CONTENT_TYPES); an error body is plain text
        response.setHeader('content-type', status >= 200 && status < 300 ? contentType : 'text/plain; charset=utf-8');
        response.setHeader('x-content-type-options', 'nosniff');
        response.setHeader('content-security-policy', "default-src 'none'; sandbox");
        upstreamRes.pipe(response);
        upstreamRes.on('end', () => {
          upstreamEnded = true;
          settle();
        });
        upstreamRes.on('error', settle);
      });
      upstream.on('error', settle);
      // pipe() only pauses the CDN response when the viewer disconnects. Without this the
      // CDN socket, the data buffered on it and this promise stay for the life of the process.
      response.on('close', () => {
        if (response.writableFinished) {
          return;
        }
        settle();
        if (!upstreamEnded) {
          upstream.destroy();
        }
      });
    });
  }
}
