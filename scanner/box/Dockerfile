FROM archlinux:base
RUN pacman -Syu --noconfirm --needed python fontconfig noto-fonts noto-fonts-cjk lbzip2 && pacman -Scc --noconfirm && rm -rf /var/cache/pacman/pkg/*
COPY bin/osu-scans bin/osu-scans-gui bin/commit bin/terms /app/bin/
COPY driver.py library.py /app/
WORKDIR /app
EXPOSE 8080
CMD ["python3", "-u", "/app/driver.py"]
