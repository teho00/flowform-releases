#!/usr/bin/env bash
# G1 experiment: build NVIDIA AmgX and the FlowFormAmgX pressure solver in WSL.
# Needs the CUDA 12.9 compiler and libraries from NVIDIA's wsl-ubuntu apt repository
# (cuda-nvcc-12-9 cuda-cudart-dev-12-9 cuda-nvtx-12-9 cuda-nvrtc-dev-12-9 cuda-profiler-api-12-9
# libcusparse-dev-12-9 libcublas-dev-12-9 libcusolver-dev-12-9 libcurand-dev-12-9 libnvjitlink-12-9),
# cmake and git. Builds only for the RTX 4060 (sm_89) unless CUDA_ARCH is set.
set -eo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
amgx_commit="${AMGX_COMMIT:-main}"
cuda_arch="${CUDA_ARCH:-89}"
export PATH=/usr/local/cuda-12.9/bin:$PATH
root="$HOME/.local/share/flowform-gpu"
src="$root/amgx-src"
export FLOWFORM_AMGX="$root/amgx"

if [[ ! -d "$src/.git" ]]; then
    git clone --recursive https://github.com/NVIDIA/AMGX.git "$src"
fi
git -C "$src" fetch -q origin
git -C "$src" checkout -q "$amgx_commit"
git -C "$src" submodule update -q --init --recursive
echo "AmgX commit $(git -C "$src" rev-parse HEAD)"

if [[ ! -f "$FLOWFORM_AMGX/lib/libamgxsh.so" ]]; then
    cmake -S "$src" -B "$src/build" -DCMAKE_BUILD_TYPE=Release -DCMAKE_NO_MPI=True \
        -DCUDA_ARCH="$cuda_arch" -DCMAKE_CUDA_ARCHITECTURES="$cuda_arch" \
        -DCMAKE_CUDA_COMPILER=/usr/local/cuda-12.9/bin/nvcc
    # nvcc needs about 2 GB per job on AmgX; WSL has 15 GB.
    cmake --build "$src/build" --target amgxsh -j "${JOBS:-6}"
    mkdir -p "$FLOWFORM_AMGX/lib" "$FLOWFORM_AMGX/include"
    cp "$src/build/libamgxsh.so" "$FLOWFORM_AMGX/lib/"
    cp "$src"/include/amgx_c.h "$src"/include/amgx_config.h "$FLOWFORM_AMGX/include/"
fi

source /opt/openfoam14/etc/bashrc
if [[ "$WM_PROJECT_VERSION" != 14 || "$WM_OPTIONS" != linux64GccDPInt32Opt ]]; then
    echo "Requires OpenFOAM Foundation 14, linux64GccDPInt32Opt." >&2
    exit 1
fi
mkdir -p "$root/amgx-build/Make"
cp "$here/FlowFormAmgX.C" "$root/amgx-build/"
cp "$here/Make/files" "$here/Make/options" "$root/amgx-build/Make/"
cd "$root/amgx-build"
wmake libso
ldd "$FOAM_USER_LIBBIN/libflowformAmgXPressure.so" | grep -E 'amgx|cusparse|cublas|not found' || true
