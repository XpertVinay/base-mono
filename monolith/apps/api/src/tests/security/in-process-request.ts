import http from 'node:http';
import { Duplex } from 'node:stream';

export interface HttpResponse {
  status: number;
  statusCode: number;
  body: any;
  headers: Record<string, any>;
  text: string;
}

export function invokeExpress(
  app: any,
  method: string,
  urlPath: string,
  options: { headers?: Record<string, string>; body?: any } = {}
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const socket = new Duplex({
      read() {},
      write(_c, _e, cb) {
        cb();
      }
    }) as any;
    socket.remoteAddress = '127.0.0.1';
    socket.encrypted = false;

    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = urlPath;

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.headers || {})) {
      headers[k.toLowerCase()] = v;
    }

    const bodyStr =
      options.body !== undefined
        ? typeof options.body === 'string'
          ? options.body
          : JSON.stringify(options.body)
        : undefined;

    if (bodyStr !== undefined && !headers['content-type']) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(bodyStr));
    }

    req.headers = headers;

    const res = new http.ServerResponse(req);
    const chunks: Buffer[] = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = ((chunk: any, ...args: any[]) => {
      if (chunk && typeof chunk !== 'function') {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return (origWrite as any)(chunk, ...args);
    }) as any;

    res.end = ((chunk?: any, ...args: any[]) => {
      if (chunk && typeof chunk !== 'function') {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      const sep = raw.indexOf('\r\n\r\n');
      const bodyPart = sep >= 0 && raw.startsWith('HTTP/') ? raw.slice(sep + 4) : raw;

      let json: any = null;
      try {
        json = bodyPart ? JSON.parse(bodyPart) : null;
      } catch {
        json = bodyPart;
      }

      const resHeaders = res.getHeaders();
      resolve({
        status: res.statusCode,
        statusCode: res.statusCode,
        body: json,
        headers: resHeaders,
        text: bodyPart
      });
      return (origEnd as any)(chunk, ...args);
    }) as any;

    res.on('error', reject);

    app(req, res);

    if (bodyStr !== undefined) {
      req.push(Buffer.from(bodyStr));
    }
    req.push(null);
  });
}

class RequestChain implements PromiseLike<HttpResponse> {
  private headers: Record<string, string> = {};
  private bodyData: any = undefined;

  constructor(
    private readonly app: any,
    private readonly method: string,
    private readonly url: string
  ) {}

  set(field: string | Record<string, string>, val?: string) {
    if (typeof field === 'object') {
      for (const [k, v] of Object.entries(field)) {
        this.headers[k.toLowerCase()] = v;
      }
    } else if (val !== undefined) {
      this.headers[field.toLowerCase()] = val;
    }
    return this;
  }

  send(data: any) {
    this.bodyData = data;
    return this;
  }

  async exec(): Promise<HttpResponse> {
    return invokeExpress(this.app, this.method, this.url, {
      headers: this.headers,
      body: this.bodyData
    });
  }

  then<TResult1 = HttpResponse, TResult2 = never>(
    onfulfilled?: ((value: HttpResponse) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.exec().then(onfulfilled, onrejected);
  }
}

export function inProcessRequest(app: any) {
  return {
    get: (url: string) => new RequestChain(app, 'GET', url),
    post: (url: string) => new RequestChain(app, 'POST', url),
    put: (url: string) => new RequestChain(app, 'PUT', url),
    delete: (url: string) => new RequestChain(app, 'DELETE', url),
    patch: (url: string) => new RequestChain(app, 'PATCH', url),
    head: (url: string) => new RequestChain(app, 'HEAD', url),
    options: (url: string) => new RequestChain(app, 'OPTIONS', url)
  };
}

export default inProcessRequest;
