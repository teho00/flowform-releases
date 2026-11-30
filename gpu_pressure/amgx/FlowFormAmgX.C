// SPDX-License-Identifier: GPL-3.0-or-later
// OpenFOAM Foundation v14 adapter for NVIDIA AmgX (GPU algebraic multigrid).
//
// Experiment G1 (HANDOFF.md): pressure solved on the GPU by AmgX PCG + AMG.
// Serial only, symmetric matrices only, no coupled interfaces.
//
// fvSolution example:
//     p
//     {
//         solver      FlowFormAmgX;
//         tolerance   1e-6;
//         relTol      0.05;
//         precision   double;        // double (dDDI) or mixed (float matrix, dDFI)
//         algorithm   AGGREGATION;   // AGGREGATION or CLASSICAL
//         resetup     yes;           // reuse the AMG hierarchy when only values change
//         options     "";            // extra AmgX "scope:key=value" pairs
//     }
//
// Convergence matches OpenFOAM: the residual sum|b - A x| / normFactor must reach
// max(tolerance, relTol * initial). Each pass solves the correction A d = r for the
// CPU residual r, scaled so that the target is AmgX's ABSOLUTE L1 criterion with
// tolerance 1; up to 5 passes (iterative refinement) until OpenFOAM's test passes.
#include "lduMatrix.H"
#include "lduInterfaceField.H"
#include "Pstream.H"
#include "Switch.H"

#include <amgx_c.h>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>
#include <type_traits>
#include <vector>

namespace
{
void check(AMGX_RC status, const char* operation)
{
    if (status != AMGX_RC_OK)
    {
        char message[4096] = {};
        AMGX_get_error_string(status, message, sizeof(message));
        throw std::runtime_error(std::string(operation) + ": " + message);
    }
}

void quiet(const char*, int) {}

// Wall time in seconds, summed over the run and printed at exit (benchmark only).
struct Timers
{
    double total = 0, matrix = 0, setup = 0, solve = 0;
} timers;

class Stopwatch
{
    double& sum_;
    const std::chrono::steady_clock::time_point start_ = std::chrono::steady_clock::now();

public:
    explicit Stopwatch(double& sum) : sum_(sum) {}
    ~Stopwatch()
    {
        sum_ += std::chrono::duration<double>(std::chrono::steady_clock::now() - start_).count();
    }
};

struct CsrLayout
{
    const int cells;
    std::vector<int> owner, neighbour;
    std::vector<int> offsets, columns;
    std::vector<int> diagonalSlot, lowerSlot, upperSlot;

    explicit CsrLayout(const Foam::lduMatrix& matrix)
    :
        cells(matrix.diag().size()),
        owner(matrix.lduAddr().lowerAddr().begin(), matrix.lduAddr().lowerAddr().end()),
        neighbour(matrix.lduAddr().upperAddr().begin(), matrix.lduAddr().upperAddr().end()),
        offsets(cells + 1, 0),
        columns(cells + 2 * owner.size()),
        diagonalSlot(cells),
        lowerSlot(owner.size()),
        upperSlot(owner.size())
    {
        std::fill(offsets.begin() + 1, offsets.end(), 1);
        for (std::size_t face = 0; face < owner.size(); ++face)
        {
            ++offsets[owner[face] + 1];
            ++offsets[neighbour[face] + 1];
        }
        for (int i = 0; i < cells; ++i) offsets[i + 1] += offsets[i];

        // Lower columns, diagonal, then upper columns: each CSR row is sorted.
        std::vector<int> cursor(offsets);
        for (std::size_t face = 0; face < owner.size(); ++face)
        {
            lowerSlot[face] = cursor[neighbour[face]]++;
            columns[lowerSlot[face]] = owner[face];
        }
        for (int i = 0; i < cells; ++i)
        {
            diagonalSlot[i] = cursor[i]++;
            columns[diagonalSlot[i]] = i;
        }
        for (std::size_t face = 0; face < owner.size(); ++face)
        {
            upperSlot[face] = cursor[owner[face]]++;
            columns[upperSlot[face]] = neighbour[face];
        }
    }

    bool matches(const Foam::lduMatrix& matrix) const
    {
        const auto& address = matrix.lduAddr();
        return matrix.diag().size() == cells
            && std::equal(owner.begin(), owner.end(), address.lowerAddr().begin(), address.lowerAddr().end())
            && std::equal(neighbour.begin(), neighbour.end(), address.upperAddr().begin(), address.upperAddr().end());
    }
};

struct Settings
{
    bool mixed = false;
    bool resetup = true;
    std::string algorithm = "AGGREGATION";
    std::string options;

    bool operator==(const Settings& other) const
    {
        return mixed == other.mixed && resetup == other.resetup
            && algorithm == other.algorithm && options == other.options;
    }

    std::string config() const
    {
        // The pressure matrix is negated on upload so AmgX sees a positive diagonal.
        std::string text =
            "config_version=2, exception_handling=1, "
            "solver(main)=PCG, main:max_iters=500, main:monitor_residual=1, "
            "main:convergence=ABSOLUTE, main:norm=L1, main:tolerance=1.0, "
            "main:print_solve_stats=0, main:obtain_timings=0, "
            "main:preconditioner(amg)=AMG, amg:max_iters=1, amg:cycle=V, "
            "amg:algorithm=" + algorithm + ", amg:max_levels=50, ";
        text += algorithm == "CLASSICAL"
            ? "amg:selector=PMIS, amg:interpolator=D2, amg:smoother(sm)=BLOCK_JACOBI, "
              "sm:relaxation_factor=0.8, amg:presweeps=1, amg:postsweeps=1, "
            : "amg:selector=SIZE_8, amg:smoother(sm)=MULTICOLOR_DILU, "
              "sm:relaxation_factor=0.9, amg:presweeps=0, amg:postsweeps=3, "
              "amg:merge_singletons=1, ";
        text += "amg:coarse_solver=DENSE_LU_SOLVER, amg:dense_lu_num_rows=64, "
            "amg:min_coarse_rows=32, amg:print_grid_stats=0, amg:print_solve_stats=0";
        if (!options.empty()) text += ", " + options;
        return text;
    }
};

class PressureSystem
{
    const CsrLayout layout_;
    const Settings settings_;
    std::vector<double> coefficients_;
    std::vector<float> narrow_;
    std::vector<double> source_, solution_;
    std::vector<float> sourceFloat_, solutionFloat_;
    AMGX_config_handle config_ = nullptr;
    AMGX_resources_handle resources_ = nullptr;
    AMGX_matrix_handle a_ = nullptr;
    AMGX_vector_handle x_ = nullptr, b_ = nullptr;
    AMGX_solver_handle solver_ = nullptr;
    bool ready_ = false;

    bool updateCoefficients(const Foam::lduMatrix& matrix)
    {
        bool changed = !ready_;
        auto update = [&](int slot, double value)
        {
            changed |= coefficients_[slot] != -value;
            coefficients_[slot] = -value;
        };
        const auto& diag = matrix.diag();
        const auto& upper = matrix.upper();
        for (int i = 0; i < layout_.cells; ++i) update(layout_.diagonalSlot[i], diag[i]);
        for (std::size_t face = 0; face < layout_.owner.size(); ++face)
        {
            update(layout_.lowerSlot[face], upper[face]);
            update(layout_.upperSlot[face], upper[face]);
        }
        return changed;
    }

    const void* values()
    {
        if (!settings_.mixed) return coefficients_.data();
        std::copy(coefficients_.begin(), coefficients_.end(), narrow_.begin());
        return narrow_.data();
    }

public:
    unsigned setups = 0, resetups = 0;

    PressureSystem(const Foam::lduMatrix& matrix, const Settings& settings)
    :
        layout_(matrix),
        settings_(settings),
        coefficients_(layout_.columns.size()),
        narrow_(settings.mixed ? coefficients_.size() : 0),
        source_(layout_.cells),
        solution_(layout_.cells),
        sourceFloat_(settings.mixed ? layout_.cells : 0),
        solutionFloat_(settings.mixed ? layout_.cells : 0)
    {
        // AmgX does not support dDFI (float matrix, double vectors) with CUDA 10.1 or later,
        // so mixed precision solves the correction entirely in float (dFFI).
        const AMGX_Mode mode = settings_.mixed ? AMGX_mode_dFFI : AMGX_mode_dDDI;
        check(AMGX_config_create(&config_, settings_.config().c_str()), "AmgX config");
        check(AMGX_resources_create_simple(&resources_, config_), "AmgX resources");
        check(AMGX_matrix_create(&a_, resources_, mode), "AmgX matrix");
        check(AMGX_vector_create(&x_, resources_, mode), "AmgX solution");
        check(AMGX_vector_create(&b_, resources_, mode), "AmgX source");
        check(AMGX_solver_create(&solver_, resources_, mode, config_), "AmgX solver");
    }

    ~PressureSystem()
    {
        if (solver_) AMGX_solver_destroy(solver_);
        if (b_) AMGX_vector_destroy(b_);
        if (x_) AMGX_vector_destroy(x_);
        if (a_) AMGX_matrix_destroy(a_);
        if (resources_) AMGX_resources_destroy(resources_);
        if (config_) AMGX_config_destroy(config_);
    }

    PressureSystem(const PressureSystem&) = delete;
    PressureSystem& operator=(const PressureSystem&) = delete;

    bool matches(const Foam::lduMatrix& matrix, const Settings& settings) const
    {
        return settings_ == settings && layout_.matches(matrix);
    }

    // Load the matrix if it changed since the last solve.
    void prepare(const Foam::lduMatrix& matrix)
    {
        const int n = layout_.cells;
        const int nnz = coefficients_.size();
        {
            Stopwatch watch(timers.matrix);
            if (!updateCoefficients(matrix)) return;
            if (!ready_)
            {
                check(AMGX_matrix_upload_all(a_, n, nnz, 1, 1, layout_.offsets.data(),
                    layout_.columns.data(), values(), nullptr), "AmgX upload matrix");
            }
            else
            {
                check(AMGX_matrix_replace_coefficients(a_, n, nnz, values(), nullptr), "AmgX update matrix");
            }
        }
        Stopwatch watch(timers.setup);
        if (!ready_)
        {
            check(AMGX_solver_setup(solver_, a_), "AmgX setup");
            ++setups;
            ready_ = true;
        }
        else if (settings_.resetup)
        {
            check(AMGX_solver_resetup(solver_, a_), "AmgX resetup");
            ++resetups;
        }
        else
        {
            check(AMGX_solver_setup(solver_, a_), "AmgX setup");
            ++setups;
        }
    }

    // Correct x by d with A d = r (r = b - A x from the CPU, in double precision) until
    // sum|r - A d| <= target. Iterative refinement: a float matrix still reaches double accuracy
    // over passes. Returns AmgX iterations.
    int correct(const Foam::scalarField& residual, Foam::scalarField& solution, double target)
    {
        Stopwatch watch(timers.solve);
        const int n = layout_.cells;
        const double scale = 1.0 / target;
        for (int i = 0; i < n; ++i)
        {
            source_[i] = -residual[i] * scale;
            solution_[i] = 0;
        }
        if (settings_.mixed)
        {
            std::copy(source_.begin(), source_.end(), sourceFloat_.begin());
            std::fill(solutionFloat_.begin(), solutionFloat_.end(), 0.0f);
            check(AMGX_vector_upload(b_, n, 1, sourceFloat_.data()), "AmgX upload source");
            check(AMGX_vector_upload(x_, n, 1, solutionFloat_.data()), "AmgX upload solution");
        }
        else
        {
            check(AMGX_vector_upload(b_, n, 1, source_.data()), "AmgX upload source");
            check(AMGX_vector_upload(x_, n, 1, solution_.data()), "AmgX upload solution");
        }
        check(AMGX_solver_solve_with_0_initial_guess(solver_, b_, x_), "AmgX solve");
        if (settings_.mixed)
        {
            check(AMGX_vector_download(x_, solutionFloat_.data()), "AmgX download solution");
            std::copy(solutionFloat_.begin(), solutionFloat_.end(), solution_.begin());
        }
        else
        {
            check(AMGX_vector_download(x_, solution_.data()), "AmgX download solution");
        }
        for (int i = 0; i < n; ++i) solution[i] += solution_[i] * target;
        int iterations = 0;
        check(AMGX_solver_get_iterations_number(solver_, &iterations), "AmgX iterations");
        return iterations;
    }
};

struct Library
{
    Library()
    {
        AMGX_register_print_callback(quiet);
        check(AMGX_initialize(), "AmgX initialize");
    }
};

struct PressureCache
{
    std::unique_ptr<PressureSystem> system;
    unsigned builds = 0, solves = 0, passes = 0, iterations = 0, setups = 0, resetups = 0;

    void reset()
    {
        if (system)
        {
            setups += system->setups;
            resetups += system->resetups;
        }
        system.reset();
    }

    ~PressureCache()
    {
        // AmgX creates its own statics after this cache, so they are gone by now: destroying
        // the handles here crashes. Count them and leave the GPU memory to the process exit.
        if (system)
        {
            setups += system->setups;
            resetups += system->resetups;
            system.release();
        }
        if (solves)
        {
            std::clog << "FlowForm AmgX pressure: solves=" << solves << ", passes=" << passes
                << ", iterations=" << iterations << ", builds=" << builds
                << ", setups=" << setups << ", resetups=" << resetups
                << ", time_total=" << timers.total << ", time_matrix=" << timers.matrix
                << ", time_setup=" << timers.setup << ", time_solve=" << timers.solve << std::endl;
        }
    }
};

PressureCache& pressureCache()
{
    static Library library;
    static PressureCache cache;
    return cache;
}
}

namespace Foam
{
class FlowFormAmgX : public lduMatrix::solver
{
    Settings settings() const
    {
        Settings result;
        const word precision = controlDict_.lookupOrDefault<word>("precision", "double");
        if (precision != "double" && precision != "mixed")
        {
            FatalErrorInFunction << "FlowFormAmgX precision must be double or mixed, not "
                << precision << exit(FatalError);
        }
        result.mixed = precision == "mixed";
        result.resetup = controlDict_.lookupOrDefault<Switch>("resetup", true);
        result.algorithm = controlDict_.lookupOrDefault<word>("algorithm", "AGGREGATION");
        if (result.algorithm != "AGGREGATION" && result.algorithm != "CLASSICAL")
        {
            FatalErrorInFunction << "FlowFormAmgX algorithm must be AGGREGATION or CLASSICAL, not "
                << result.algorithm << exit(FatalError);
        }
        result.options = controlDict_.lookupOrDefault<string>("options", "");
        return result;
    }

public:
    TypeName("FlowFormAmgX");
    using lduMatrix::solver::solver;

    solverPerformance solve(scalarField& psi, const scalarField& source, direction cmpt) const override
    {
        static_assert(std::is_same<Foam::label, int>::value, "32-bit OpenFOAM labels required");
        static_assert(std::is_same<Foam::scalar, double>::value, "Double precision OpenFOAM required");
        Stopwatch watch(timers.total);
        if (Pstream::parRun())
        {
            FatalErrorInFunction << "FlowFormAmgX requires a single MPI-free case." << exit(FatalError);
        }
        forAll(interfaces_, patch)
        {
            if (interfaces_.set(patch))
            {
                FatalErrorInFunction << "FlowFormAmgX does not support coupled interfaces." << exit(FatalError);
            }
        }
        scalarField product(source.size()), scratch(source.size());
        matrix_.Amul(product, psi, interfaceBouCoeffs_, interfaces_, cmpt);
        const scalar norm = this->normFactor(psi, source, product, scratch);
        solverPerformance performance(typeName, fieldName_);
        performance.initialResidual() = gSumMag(source - product) / norm;
        performance.finalResidual() = performance.initialResidual();
        if (minIter_ == 0 && performance.checkConvergence(tolerance_, relTol_)) return performance;

        // sum|b - A x| target for OpenFOAM's convergence test, with a small margin.
        const scalar goal = max(tolerance_, relTol_ * performance.initialResidual());
        const double target = 0.99 * goal * norm;
        try
        {
            PressureCache& cache = pressureCache();
            const Settings wanted = settings();
            if (!cache.system || !cache.system->matches(matrix_, wanted))
            {
                cache.reset();
                cache.system = std::make_unique<PressureSystem>(matrix_, wanted);
                ++cache.builds;
            }
            cache.system->prepare(matrix_);
            ++cache.solves;
            // AmgX checks its own recursive residual; repeat if the true residual is not there yet.
            const label passes = max(1, maxIter_ > 0 ? min(maxIter_, label(5)) : label(5));
            for (label pass = 0; pass < passes; ++pass)
            {
                scratch = source - product;
                const int iterations = cache.system->correct(scratch, psi, target);
                ++cache.passes;
                cache.iterations += iterations;
                performance.nIterations() += iterations;
                matrix_.Amul(product, psi, interfaceBouCoeffs_, interfaces_, cmpt);
                performance.finalResidual() = gSumMag(source - product) / norm;
                if (!std::isfinite(performance.finalResidual())
                    || performance.checkConvergence(tolerance_, relTol_)) break;
            }
            if (cache.solves == 1)
            {
                Info<< "FlowForm AmgX pressure: " << (wanted.mixed ? "mixed" : "double")
                    << " precision, " << wanted.algorithm.c_str() << endl;
            }
        }
        catch (const std::exception& error)
        {
            FatalErrorInFunction << error.what() << exit(FatalError);
        }
        if (!std::isfinite(performance.finalResidual()))
        {
            FatalErrorInFunction << "AmgX pressure residual is not finite for " << fieldName_ << exit(FatalError);
        }
        return performance;
    }
};

defineTypeNameAndDebug(FlowFormAmgX, 0);
lduMatrix::solver::addsymMatrixConstructorToTable<FlowFormAmgX> addAmgXSymmetric_;


// Benchmark only: runs the solver named by innerSolver (e.g. GAMG) with the same controls and
// sums its wall time, so the CPU pressure time can be compared with FlowFormAmgX. In parallel
// every process prints its own time.
struct InnerTimer
{
    double seconds = 0;
    unsigned solves = 0;

    ~InnerTimer()
    {
        if (solves)
        {
            std::clog << "FlowForm timed pressure: solves=" << solves << ", time_total=" << seconds << std::endl;
        }
    }
};

InnerTimer innerTimer;

class FlowFormTimed : public lduMatrix::solver
{
public:
    TypeName("FlowFormTimed");
    using lduMatrix::solver::solver;

    solverPerformance solve(scalarField& psi, const scalarField& source, direction cmpt) const override
    {
        Stopwatch watch(innerTimer.seconds);
        ++innerTimer.solves;
        dictionary controls(controlDict_);
        controls.set("solver", controlDict_.lookup<word>("innerSolver"));
        return lduMatrix::solver::New(fieldName_, matrix_, interfaceBouCoeffs_, interfaceIntCoeffs_,
            interfaces_, controls)->solve(psi, source, cmpt);
    }
};

defineTypeNameAndDebug(FlowFormTimed, 0);
lduMatrix::solver::addsymMatrixConstructorToTable<FlowFormTimed> addTimedSymmetric_;
}
