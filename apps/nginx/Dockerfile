ARG NGINX_IMAGE=nginx:1.30.6-alpine-slim@sha256:3028fc1419f99b95c1c69f844bbaf49dc1b881750c51b497fc721ac4f02a14e6

FROM ${NGINX_IMAGE} AS builder

RUN apk add --no-cache \
    build-base \
    cmake \
    curl \
    linux-headers \
    openssl-dev \
    pcre2-dev \
    zlib-dev

WORKDIR /build

RUN curl --fail --location --retry 2 \
        https://nginx.org/download/nginx-1.30.6.tar.gz \
        -o nginx.tar.gz \
    && echo '1b04fcb5a7ee3df573b1a0d792cf1f1cfc02d30d03592f2f04b2b2842d9f42364957f4420e53af380b9fffd5eb4a3a5c11f6d71643168db25baeea748cf94fa2  nginx.tar.gz' \
        | sha512sum -c - \
    && curl --fail --location --retry 2 \
        https://codeload.github.com/google/ngx_brotli/tar.gz/a71f9312c2deb28875acc7bacfdd5695a111aa53 \
        -o ngx-brotli.tar.gz \
    && echo '1d21be34f3b7b6d05a8142945e59b3a47665edcdfe0f3ee3d3dbef121f90c08c  ngx-brotli.tar.gz' \
        | sha256sum -c - \
    && curl --fail --location --retry 2 \
        https://codeload.github.com/google/brotli/tar.gz/db24a98aed38a16de78cc05ca15cdd8dc2a0d92d \
        -o brotli.tar.gz \
    && echo '113b9685dfc14dd2f3360d077283266eec2fbdfb0fe3e5600f11be151da0d68e  brotli.tar.gz' \
        | sha256sum -c - \
    && tar -xzf nginx.tar.gz \
    && mkdir ngx_brotli \
    && tar -xzf ngx-brotli.tar.gz --strip-components=1 -C ngx_brotli \
    && mkdir -p ngx_brotli/deps/brotli \
    && tar -xzf brotli.tar.gz --strip-components=1 -C ngx_brotli/deps/brotli

RUN cmake \
        -S ngx_brotli/deps/brotli \
        -B ngx_brotli/deps/brotli/out \
        -DCMAKE_BUILD_TYPE=Release \
        -DBUILD_SHARED_LIBS=OFF \
        -DCMAKE_POSITION_INDEPENDENT_CODE=ON \
        -DBROTLI_BUILD_TOOLS=OFF \
        -DBROTLI_DISABLE_TESTS=ON \
    && cmake --build ngx_brotli/deps/brotli/out \
        --parallel 2 \
        --target brotlienc

WORKDIR /build/nginx-1.30.6

RUN test "$NGINX_VERSION" = 1.30.6 \
    && NGINX_CONFIGURE_ARGS="$(nginx -V 2>&1 \
        | sed -n 's/^configure arguments: //p')" \
    && test -n "$NGINX_CONFIGURE_ARGS" \
    && case "$NGINX_CONFIGURE_ARGS" in \
        *--with-compat*) ;; \
        *) exit 1 ;; \
       esac \
    && eval "./configure ${NGINX_CONFIGURE_ARGS} \
        --add-dynamic-module=/build/ngx_brotli" \
    && make -j2 modules

FROM ${NGINX_IMAGE}

COPY --from=builder \
    /build/nginx-1.30.6/objs/ngx_http_brotli_filter_module.so \
    /usr/lib/nginx/modules/

COPY --from=builder \
    /build/ngx_brotli/LICENSE \
    /usr/share/licenses/ngx-brotli/LICENSE

COPY --from=builder \
    /build/ngx_brotli/deps/brotli/LICENSE \
    /usr/share/licenses/brotli/LICENSE

COPY nginx.conf /etc/nginx/nginx.conf

USER nginx

EXPOSE 8080 8443