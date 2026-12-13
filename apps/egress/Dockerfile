FROM alpine:3.22
RUN apk add --no-cache squid
COPY squid.conf /etc/squid/squid.conf
EXPOSE 3128
CMD ["sh", "-c", "squid -z -f /etc/squid/squid.conf 2>/dev/null; exec squid -N -f /etc/squid/squid.conf"]
