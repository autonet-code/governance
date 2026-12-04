const { expect } = require("chai");
const { ethers } = require("hardhat");
const P = require("./helpers/projects");

// Hedera build: the contracts here that receive index tokens associate themselves with an HTS token
// (HIP-719) so Hedera delivers it to them. The Registry (the treasury) and ToolBond at anyone's call,
// an ERC20 project at initialize. MockHtsToken refuses transfers to contracts not associated with it.
describe("Hedera token association (Registry, ToolBond, ERC20Project)", function () {
  let hts, H, other;

  beforeEach(async function () {
    [, other] = await ethers.getSigners();
    hts = await (await ethers.getContractFactory("MockHtsToken")).deploy();
    H = await hts.getAddress();
  });

  for (const name of ["Registry", "ToolBond"]) {
    describe(name, function () {
      let c;
      beforeEach(async function () {
        c = await (await ethers.getContractFactory(name)).deploy();
      });

      it("anyone associates it, and then it can receive the token", async function () {
        await expect(hts.transfer(await c.getAddress(), 1n)).to.be.revertedWith("TOKEN_NOT_ASSOCIATED_TO_ACCOUNT");
        await expect(c.connect(other).associateToken(H)).to.emit(c, "TokenAssociated").withArgs(H, 22n);
        expect(await hts.associated(await c.getAddress())).to.equal(true);
        expect(await hts.associated(other.address)).to.equal(false);
        await hts.transfer(await c.getAddress(), 1n);
        expect(await hts.balanceOf(await c.getAddress())).to.equal(1n);
      });

      it("already associated counts as done; any other response code reverts", async function () {
        await hts.setNextCode(194);
        await expect(c.associateToken(H)).to.emit(c, "TokenAssociated").withArgs(H, 194n);
        await hts.setNextCode(7);
        await expect(c.associateToken(H)).to.be.revertedWithCustomError(c, "TokenAssociationFailed").withArgs(H, 7n);
      });

      it("a token without HIP-719 reverts", async function () {
        const plain = await (await ethers.getContractFactory("TestToken")).deploy();
        await expect(c.associateToken(await plain.getAddress())).to.be.reverted;
      });
    });
  }

  describe("ERC20Project", function () {
    let f, author;
    beforeEach(async function () {
      f = await P.economyFixture();
      [, , , , author] = await ethers.getSigners();
      await f.rep.mint(author.address, ethers.parseEther("1000"));
    });

    it("a project paid in an HTS token associates itself at initialize and can be funded", async function () {
      const project = await P.createProject(f.economy, { author, token: hts });
      const at = await project.getAddress();
      expect(await hts.associated(at)).to.equal(true);
      await hts.approve(at, 1000n);
      await project.sendFunds(1000n);
      expect(await hts.balanceOf(at)).to.equal(1000n);
    });

    it("a project in an ordinary ERC20 is created as before (the association call fails and is ignored)", async function () {
      const project = await P.createProject(f.economy, { author, token: f.token });
      expect(await project.token()).to.equal(await f.token.getAddress());
    });
  });
});
